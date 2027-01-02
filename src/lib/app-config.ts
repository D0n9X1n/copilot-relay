// Runtime YAML config loader/writer with hot-reload support for ~/.copilot-relay/config.yaml.
import fs from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  configurableReasoningEfforts,
  defaultModelRouting,
  defaultReasoningEffort,
  isConfiguredReasoningEffort,
  type ConfiguredReasoningEffort,
} from "~/lib/models"
import {
  assertFileSnapshotUnchanged,
  FileConflictError,
  readFileSnapshot,
  sameFileSnapshot,
  writeFileSnapshot,
  type FileSnapshot,
} from "~/lib/atomic-file"
import { log } from "~/lib/log"
import { paths } from "~/lib/paths"
import { terminalText } from "~/lib/terminal"

// Parser and validation errors can reach the terminal. They never quote config values.
export class ConfigValidationError extends Error {}

export const logLevels = ["error", "info", "debug"] as const
export type LogLevelName = (typeof logLevels)[number]

export interface AppConfig {
  apiKey: string
  captureFailures: boolean
  copilotBaseUrl: string
  host: string
  logLevel: LogLevelName
  logRetentionDays: number
  models: string[]
  port: number
  statusIcon: boolean
  // The share of failed requests, in percent, above which the status icon turns red.
  statusIconFailurePercent: number
  thinkEffort: ConfiguredReasoningEffort
  updateCheck: boolean
  upstreamTimeoutSeconds: number
  youngGenerationMiB: number
  webSearchBackend?: string
  upstreamProxy?: string
  claudeUpstreamApi?: "auto" | "messages" | "chat-completions"
  // The estimated cost per local day above which the relay logs a warning; it never blocks a request.
  dailyBudgetUsd?: number
}

/**
 * Values used when a key is absent from the user's config.
 *
 * readAppConfig() writes the resolved config back to disk, so an existing
 * install has every key materialized and never consults these again. Changing
 * one therefore affects fresh installs only, by design: copilot-relay does not
 * rewrite a value the user's config already holds.
 */
const defaultConfig: AppConfig = {
  apiKey: "",
  captureFailures: true,
  copilotBaseUrl: "https://api.githubcopilot.com",
  host: "127.0.0.1",
  logLevel: "info",
  logRetentionDays: 3,
  models: [...defaultModelRouting.models],
  port: 4142,
  statusIcon: true,
  statusIconFailurePercent: 10,
  thinkEffort: defaultReasoningEffort,
  updateCheck: true,
  upstreamTimeoutSeconds: 180,
  youngGenerationMiB: 4,
  webSearchBackend: undefined,
  // Empty, not "env": this default is written into every existing config on upgrade, and an
  // install with an unrelated HTTPS_PROXY set must not silently change its route.
  upstreamProxy: undefined,
  claudeUpstreamApi: "auto",
  dailyBudgetUsd: undefined,
}

const isLogLevelName = (value: unknown): value is LogLevelName =>
  typeof value === "string"
  && logLevels.includes(value.toLowerCase() as LogLevelName)

export const normalizeLogLevel = (value: unknown): LogLevelName | undefined => {
  if (value === undefined) {
    return undefined
  }

  if (typeof value !== "string") {
    throw new ConfigValidationError(
      `Invalid logLevel: expected one of ${logLevels.join(", ")}`,
    )
  }

  const normalized = value.toLowerCase()
  if (!isLogLevelName(normalized)) {
    // Never repeat the value: this message is logged at startup and on hot reload, and a value
    // typed under the wrong key can be a credential.
    throw new ConfigValidationError(
      `Invalid logLevel: expected one of ${logLevels.join(", ")}`,
    )
  }

  return normalized
}

const normalizeBoolean = (value: unknown, key: string): boolean | undefined => {
  if (value === undefined) {
    return undefined
  }

  if (value === true || value === "true") {
    return true
  }

  if (value === false || value === "false") {
    return false
  }

  throw new ConfigValidationError(`Invalid ${key}: expected true or false`)
}

const normalizeClaudeUpstreamApi = (value: unknown): AppConfig["claudeUpstreamApi"] => {
  if (value === undefined) {
    return undefined
  }

  if (value === "auto" || value === "messages" || value === "chat-completions") {
    return value
  }

  throw new ConfigValidationError("Invalid claudeUpstreamApi: expected auto, messages, or chat-completions")
}

const normalizeInteger = (
  value: unknown,
  key: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined => {
  if (value === undefined) {
    return undefined
  }

  // parseConfigYaml returns every scalar as a string, so a plain digit string is read as a number.
  const candidate = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value

  if (
    typeof candidate !== "number"
    || !Number.isSafeInteger(candidate)
    || candidate < minimum
    || candidate > maximum
  ) {
    throw new ConfigValidationError(`Invalid ${key}: expected an integer from ${minimum} to ${maximum}`)
  }

  return candidate
}

const normalizeString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined

const normalizeRequiredString = (value: unknown, key: string): string | undefined => {
  if (value === undefined) {
    return undefined
  }

  const normalized = normalizeString(value)
  if (normalized === undefined) {
    throw new ConfigValidationError(`Invalid ${key}: expected a non-empty string`)
  }

  return normalized
}

// A fixed string: the rejected value is never interpolated, for the reason given in normalizeLogLevel.
const invalidApiKeyMessage = "Invalid apiKey: expected empty, or at least 16 visible ASCII characters with no spaces; leave it empty to accept any key"

/**
 * Validates the optional inbound apiKey. Empty disables it.
 *
 * A set key is at least 16 visible ASCII characters. It travels in an HTTP
 * header, which cannot carry a space, a control byte or a non-ASCII character
 * reliably. Every logged copy of it is redacted as text, which would also hide
 * any ordinary text that a very short key happened to match.
 */
export const normalizeApiKey = (value: unknown): string | undefined => {
  if (value === undefined) {
    return undefined
  }

  if (typeof value !== "string") {
    throw new ConfigValidationError(invalidApiKeyMessage)
  }

  const trimmed = value.trim()
  if (trimmed !== "" && !/^[\x21-\x7E]{16,}$/.test(trimmed)) {
    throw new ConfigValidationError(invalidApiKeyMessage)
  }

  return trimmed
}

/**
 * A conventional http(s) URL: scheme followed by a literal "//" authority.
 *
 * WHATWG is far more permissive than this. `https:host/path`, `https:/host/path`
 * and `https:\\host\path` all parse, all normalize to a real origin with the
 * tail in the path, and all work upstream - so a protocol check alone lets them
 * through. None of them can be found again in arbitrary log text: practical URL
 * detection anchors on a literal "://", and loosening that to chase a bare
 * "https:" would start matching ordinary prose. Requiring the authority prefix
 * is the one boundary where this has a definite answer.
 */
const conventionalHttpUrlPattern = /^https?:\/\//i

/**
 * Raw characters that cannot be delimited safely in rendered log text.
 *
 * A raw apostrophe is the clearest case. WHATWG accepts it and leaves it raw
 * in the path, so the configured value keeps it - and inspect() renders that
 * value inside quotes, where the apostrophe reads as the closing delimiter.
 * Any URL scan ends there, and the rest of the path prints in full. Quotes,
 * backticks and angle brackets are the same story; whitespace ends a URL for
 * every reader and scanner alike; and tab and newline are worse still,
 * because URL parsing strips them, so the stored value would not even match
 * what is sent upstream.
 *
 * Rejecting the raw byte costs nothing: every one of these has a
 * percent-encoded spelling that is unambiguous in log text and is accepted
 * here unchanged.
 */
const unsafeRawDelimiterPattern = /['"`<>\s\u0000-\u001F\u007F]/

/**
 * Both fixed strings. The rejected value is never interpolated: these messages
 * reach the terminal and, via the startup failure path, the log file, which is
 * exactly the disclosure being prevented.
 */
const invalidCopilotBaseUrlMessage =
  "Invalid copilotBaseUrl: expected an absolute http(s) URL, e.g. https://api.githubcopilot.com"
const copilotBaseUrlCredentialsMessage =
  "Invalid copilotBaseUrl: URL credentials (user:password@host) are not supported; remove them and use a plain https URL"
const copilotBaseUrlDelimiterMessage =
  "Invalid copilotBaseUrl: quotes, backticks, angle brackets, whitespace and control characters must be percent-encoded"

/**
 * Validates copilotBaseUrl as a conventional HTTP(S) URL without credentials.
 *
 * Four rules:
 *
 * The value is concatenated as `${base}${path}` for every upstream call, so it
 * must be something the HTTP client accepts. A relative or non-HTTP value fails at
 * request time as an unrelated-looking fetch error; failing here names the key.
 *
 * It must be written with an explicit `http://` or `https://` authority. See
 * conventionalHttpUrlPattern: the shorthand forms WHATWG also accepts are
 * unfindable in log text, so a configured secret in one of them cannot be
 * redacted by anything downstream. Rejecting is the only safe answer, and this
 * is the only place with enough context to give it.
 *
 * Raw quote-like characters, angle brackets, whitespace and control bytes are
 * rejected for the same reason - see unsafeRawDelimiterPattern. They are what
 * marks the end of a URL in rendered text, so a value containing one cannot be
 * matched whole afterwards. Their percent-encoded forms are accepted.
 *
 * URL userinfo (`https://user:pass@host`) is rejected rather than passed
 * through. It would become an Authorization header the relay replaces, so accepting it
 * buys only a credential written to the log on every start.
 *
 * The accepted value is returned as the trimmed original, never URL-normalized.
 * Round-tripping through URL would add a trailing slash, lowercase the host and
 * re-encode the path, silently changing both the request URL and what gets
 * written back to config.yaml.
 */
export const normalizeCopilotBaseUrl = (value: unknown): string | undefined => {
  const trimmed = normalizeString(value)
  if (trimmed === undefined) {
    return undefined
  }

  // Before new URL(), because the shorthand this rejects parses successfully -
  // it is a valid URL, just not one that can be redacted later.
  if (!conventionalHttpUrlPattern.test(trimmed)) {
    throw new ConfigValidationError(invalidCopilotBaseUrlMessage)
  }

  // Also before new URL(), for two reasons: it accepts every one of these, and
  // it silently strips tab and newline - so by the time it returned, the value
  // stored in config.yaml would no longer match the URL actually requested.
  if (unsafeRawDelimiterPattern.test(trimmed)) {
    throw new ConfigValidationError(copilotBaseUrlDelimiterMessage)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ConfigValidationError(invalidCopilotBaseUrlMessage)
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigValidationError(invalidCopilotBaseUrlMessage)
  }

  if (parsed.username || parsed.password) {
    throw new ConfigValidationError(copilotBaseUrlCredentialsMessage)
  }

  return trimmed
}

/**
 * Fixed strings, like the copilotBaseUrl messages: a proxy URL can carry a password, and these
 * messages reach the terminal and the log, so the rejected value is never repeated.
 */
const invalidUpstreamProxyMessage =
  "Invalid upstreamProxy: expected empty, env, or an absolute http(s) proxy URL such as http://proxy.example:3128"
const upstreamProxyPathMessage =
  "Invalid upstreamProxy: a proxy URL takes no path, query or fragment"
const upstreamProxyCredentialsMessage =
  "Invalid upstreamProxy: credentials need both a username and a password, with reserved characters percent-encoded"

const canDecodeURIComponent = (value: string): boolean => {
  try {
    decodeURIComponent(value)
    return true
  } catch {
    return false
  }
}

/**
 * Validates upstreamProxy: empty, the literal "env", or an absolute http(s) proxy URL.
 *
 * Each rule stops a value that would fail later and less clearly. A path, query or fragment means
 * nothing to a proxy. A username without a password, or the reverse, sends no Proxy-Authorization
 * at all. A malformed percent-escape in the credentials cannot be decoded. The explicit "http://" or
 * "https://" prefix is required for the reason copilotBaseUrl requires it: the shorthand forms
 * WHATWG also accepts are not URLs anyone would recognize in a log line.
 *
 * Userinfo is accepted, unlike in copilotBaseUrl: it is how a proxy takes Basic credentials, and
 * configureUpstreamDispatcher registers it with the log redaction when it builds the dispatcher.
 *
 * The accepted value is the trimmed original, which is what the dispatcher is built from.
 */
export const normalizeUpstreamProxy = (value: unknown): string | undefined => {
  const trimmed = normalizeString(value)
  if (trimmed === undefined || trimmed === "env") {
    return trimmed
  }

  if (!conventionalHttpUrlPattern.test(trimmed)) {
    throw new ConfigValidationError(invalidUpstreamProxyMessage)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ConfigValidationError(invalidUpstreamProxyMessage)
  }

  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new ConfigValidationError(upstreamProxyPathMessage)
  }

  const hasUsername = parsed.username !== ""
  const hasPassword = parsed.password !== ""
  if (
    hasUsername !== hasPassword
    || !canDecodeURIComponent(parsed.username)
    || !canDecodeURIComponent(parsed.password)
  ) {
    throw new ConfigValidationError(upstreamProxyCredentialsMessage)
  }

  return trimmed
}

class InvalidThinkEffortError extends ConfigValidationError {
  constructor() {
    super(`Invalid thinkEffort. Valid values: ${configurableReasoningEfforts.join(", ")}. "none" is not allowed as a configured default.`)
    this.name = "InvalidThinkEffortError"
  }
}

export const normalizeThinkEffort = (
  value: unknown,
): ConfiguredReasoningEffort | undefined => {
  if (value === undefined) {
    return undefined
  }

  if (typeof value === "string") {
    const normalized = value.toLowerCase() === "minimal" ? "low" : value.toLowerCase()
    if (isConfiguredReasoningEffort(normalized)) {
      return normalized
    }
  }

  throw new InvalidThinkEffortError()
}

export const normalizeUpstreamTimeoutSeconds = (
  value: unknown,
): number | undefined => {
  if (value === undefined) {
    return undefined
  }

  const timeout =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0) {
    throw new ConfigValidationError("Invalid upstreamTimeoutSeconds: expected a non-negative integer (0 disables the deadline)")
  }

  return timeout
}

// Zero is refused rather than read as "no budget" or "no spending". The value is never repeated, for
// the reason given in normalizeLogLevel.
export const normalizeDailyBudgetUsd = (value: unknown): number | undefined => {
  const text = typeof value === "string" ? value.trim() : value
  if (text === undefined || text === "") {
    return undefined
  }

  const amount = typeof text === "string" && /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ConfigValidationError("Invalid dailyBudgetUsd: expected empty, or an amount above 0 such as 25 or 7.50")
  }

  return amount
}

const readDefaultConfigTemplate = async (): Promise<string> => {
  let currentDir = dirname(fileURLToPath(import.meta.url))

  // Both src/ and a packaged dist/ locate the package-level template this way.
  while (true) {
    try {
      return await fs.readFile(resolve(currentDir, "config.default.yaml"), "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error
      }

      const parentDir = dirname(currentDir)
      if (parentDir === currentDir) {
        return ""
      }

      currentDir = parentDir
    }
  }
}

const configAliases: Record<string, string> = {
  gpt_model: "gptModel",
  opus_model: "opusModel",
  claude_setup: "claudeSetup",
  codex_setup: "codexSetup",
  api_key: "apiKey",
  capture_failures: "captureFailures",
  copilot_base_url: "copilotBaseUrl",
  log_level: "logLevel",
  log_retention_days: "logRetentionDays",
  status_icon: "statusIcon",
  status_icon_failure_percent: "statusIconFailurePercent",
  think_effort: "thinkEffort",
  update_check: "updateCheck",
  upstream_proxy: "upstreamProxy",
  upstream_timeout_seconds: "upstreamTimeoutSeconds",
  web_search_backend: "webSearchBackend",
  claude_upstream_api: "claudeUpstreamApi",
  daily_budget_usd: "dailyBudgetUsd",
}

const configKeys = Object.keys(defaultConfig) as Array<keyof AppConfig>

// Historical slot defaults are independent of the model list used for new installs.
const oldSlots = { gptModel: "gpt-6.2-astra", opusModel: "claude-opus-5.5" }

// The only collection supported by this configuration is the ordered models block list.
// Quoted hashes in scalar values stay literal; only whitespace-delimited hashes comment.
const parseYamlScalar = (value: string): string => {
  const trimmed = value.replace(/^[ \t]+|[ \t]+$/g, "")
  if (trimmed.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?[ \t]*$/.exec(trimmed)
    if (match) {
      return match[1].replaceAll("''", "'")
    }
  } else if (trimmed.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")(?:[ \t]+#.*)?[ \t]*$/.exec(trimmed)
    if (match) {
      try {
        return JSON.parse(match[1]) as string
      } catch {
        // An invalid escape falls through to the unsupported-syntax error below.
      }
    }
  } else {
    const plain = trimmed.replace(/(^|[ \t]+)#.*$/, "")

    // A value that starts with one of these YAML indicators, or contains ": ", means something
    // other than a plain string to a full YAML parser, so it is rejected rather than read
    // differently here.
    if (!/^[\[\]{},&*!>|%@`]/.test(plain) && !/^[-?](?:[ \t]|$)|:(?:[ \t]|$)/.test(plain)) {
      return plain
    }
  }

  throw new ConfigValidationError("Invalid config scalar: unsupported YAML syntax")
}

const invalidModels = "Invalid models: expected a nonempty block list of unique model IDs"
const unsafeConfigText = /[\x00-\x08\x0a-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u

const modelSpelling = /^ *([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})(?:\[1[mM]\])* *$/

// Validate before trimming or case folding, so a control or Unicode lookalike can't disappear.
const normalizeModelId = (value: unknown, errorMessage = invalidModels): string => {
  const match = typeof value === "string" && modelSpelling.exec(value)
  if (!match || unsafeConfigText.test(value)) {
    throw new ConfigValidationError(errorMessage)
  }

  return match[1].toLowerCase()
}

const normalizeModels = (values: unknown): string[] => {
  if (!Array.isArray(values) || !values.length) {
    throw new ConfigValidationError(invalidModels)
  }

  const models = new Set<string>()
  for (const value of values) {
    const id = normalizeModelId(value)
    if (models.has(id)) {
      throw new ConfigValidationError(invalidModels)
    }

    models.add(id)
  }

  return [...models]
}

const listItem = /^( *)- +(.*)$/

// Line numbers belong to the unmodified snapshot, including its initial BOM.
const parseConfigYaml = (document: string, itemLines?: number[], oldLines?: number[]): Record<string, unknown> => {
  const content = document.startsWith("﻿") ? document.slice(1) : document
  const lines = content.split(/\r?\n/)
  let slots: typeof oldSlots | undefined
  const config: Record<string, unknown> = {}
  const seen = new Set<string>()
  let models: string[] | undefined
  let indent: number | undefined
  for (const [index, line] of lines.entries()) {
    if (unsafeConfigText.test(line)) {
      throw new ConfigValidationError(`Invalid config text on line ${index + 1}`)
    }

    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue
    }

    const item = models && listItem.exec(line)
    if (item && models) {
      indent ??= item[1].length
      if (item[1].length !== indent) {
        throw new ConfigValidationError(`Invalid models indentation on line ${index + 1}`)
      }

      models.push(parseYamlScalar(item[2]))
      itemLines?.push(index)
      continue
    }

    const match = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]*:(?=[ \t]|$)[ \t]*(.*)$/.exec(line)
    if (!match) {
      throw new ConfigValidationError(`Invalid config syntax on line ${index + 1}: expected a key or a model list item`)
    }

    models = undefined
    const [, key, value] = match
    const canonical = Object.hasOwn(configAliases, key) ? configAliases[key] : key
    if (seen.has(canonical)) {
      throw new ConfigValidationError(`Duplicate config key on line ${index + 1}`)
    }

    seen.add(canonical)
    if (canonical === "models") {
      if (value !== "" && !value.startsWith("#")) {
        throw new ConfigValidationError(invalidModels)
      }

      models = []
      config.models = models
    } else {
      const scalar = parseYamlScalar(value)
      if (unsafeConfigText.test(scalar)) {
        throw new ConfigValidationError(`Invalid config scalar on line ${index + 1}`)
      }

      const oldSlot = canonical === "gptModel" || canonical === "opusModel"
      if (oldSlot || canonical === "claudeSetup" || canonical === "codexSetup") {
        slots ??= { ...oldSlots }
        oldLines?.push(index)
        if (oldSlot) {
          slots[canonical] = normalizeModelId(scalar, `Invalid ${key}: expected a model ID (line ${index + 1})`)
        } else if (!/^(?:true|false)$/i.test(scalar)) {
          throw new ConfigValidationError(`Invalid ${key}: expected true or false (line ${index + 1})`)
        }
      } else if (Object.hasOwn(defaultConfig, canonical)) {
        config[canonical] = scalar
      }
    }
  }

  if (slots) {
    if (seen.has("models")) {
      throw new ConfigValidationError("Cannot mix old model or setup keys with models in config.yaml. Choose one format.")
    }

    config.models = [...new Set([slots.gptModel, slots.opusModel])]
  }

  return config
}

const materializeMissingKeys = (
  document: string,
  raw: Record<string, unknown>,
  config: AppConfig,
): string => {
  const missing = new Set(configKeys.filter((key) => !Object.hasOwn(raw, key)))
  if (missing.size === 0) {
    return document
  }

  // Reuse the generated guidance only for absent keys. Never serialize an
  // explicitly supplied value over its spelling, comments, or unknown neighbors.
  // serializeConfig writes each key, with its guidance, as its own blank-line-separated section.
  const additions = serializeConfig(config)
    .split("\n\n")
    .filter((section) => {
      const key = /^([A-Za-z][A-Za-z0-9]*):/m.exec(section)?.[1]
      return key !== undefined && missing.has(key as keyof AppConfig)
    })
    .join("\n\n")
    .trimEnd()

  // Follow the document's own line endings, so a CRLF file is not left with mixed ones.
  const newline = document.includes("\r\n") ? "\r\n" : "\n"
  const separator = document && !document.endsWith("\n") ? newline : ""
  const ending = document.endsWith("\n") ? newline : ""
  return document + separator + newline + additions.replaceAll("\n", newline) + ending
}

const serializeConfig = (config: AppConfig): string =>
  [
    "# copilot-relay configuration",
    "#",
    "# Valid complete edits hot-reload without rewriting this file.",
    "# host, port, upstreamProxy, and youngGenerationMiB require restart.",
    "",
    "# Local host for the Claude Code-compatible HTTP server.",
    `host: ${config.host}`,
    "",
    "# Local port for the HTTP server.",
    `port: ${config.port}`,
    "",
    "# Key clients must send as x-api-key or Authorization: Bearer; empty disables it.",
    "# Set one before binding host beyond loopback.",
    `apiKey: ${config.apiKey}`,
    "",
    "# GitHub Copilot API base URL.",
    `copilotBaseUrl: ${config.copilotBaseUrl}`,
    "",
    "# Outbound proxy for Copilot and GitHub calls. Empty connects directly; env uses",
    "# HTTPS_PROXY, HTTP_PROXY and NO_PROXY; or a URL such as http://proxy.example:3128.",
    `upstreamProxy: ${config.upstreamProxy ?? ""}`,
    "",
    "# Let status ask npm once a day whether a newer copilot-relay exists. Nothing updates by itself.",
    `updateCheck: ${config.updateCheck}`,
    "",
    "# Show a status icon in the macOS menu bar or the Windows taskbar while the relay runs in the",
    "# background. It turns red above this percentage of failed requests in the last hour.",
    `statusIcon: ${config.statusIcon}`,
    `statusIconFailurePercent: ${config.statusIconFailurePercent}`,
    "",
    "# Log verbosity:",
    "#   error - startup/preflight/request failures only",
    "#   info  - errors plus status, model/effort and semantic completion summaries",
    "#   debug - info plus full private bodies in ~/.copilot-relay/captures; may contain secrets",
    `logLevel: ${config.logLevel}`,
    "",
    "# Keep raw failure/indeterminate bodies privately in ~/.copilot-relay/failures.",
    "# Success bodies stay in memory; a large one is written, then deleted, not erased.",
    "# Bodies may contain secrets; false disables this, not debug captures.",
    `captureFailures: ${config.captureFailures}`,
    "",
    "# Number of days to keep relay logs and settled captures.",
    `logRetentionDays: ${config.logRetentionDays}`,
    "",
    `# Fallback effort when the request omits it: ${configurableReasoningEfforts.join(", ")}.`,
    `thinkEffort: ${config.thinkEffort}`,
    "",
    "# Max seconds for one request's upstream calls; 0 disables the relay deadline.",
    `upstreamTimeoutSeconds: ${config.upstreamTimeoutSeconds}`,
    "",
    "# MiB for each of V8's two young generation semi-spaces, 0 to 64. Smaller uses less memory",
    "# for slightly more garbage collection. 0 keeps Node's own sizing. Takes effect on restart.",
    `youngGenerationMiB: ${config.youngGenerationMiB}`,
    "",
    "# Copilot model used for bridge-managed Claude WebSearch. Empty uses the first compatible selected Responses model.",
    `webSearchBackend: ${config.webSearchBackend ?? ""}`,
    "",
    "# Claude upstream protocol: auto, messages, or chat-completions.",
    `claudeUpstreamApi: ${config.claudeUpstreamApi ?? "auto"}`,
    "",
    "# Log a warning when a day's estimated cost in USD passes this amount. Empty sets none;",
    "# requests are never blocked.",
    `dailyBudgetUsd: ${config.dailyBudgetUsd ?? ""}`,
    "",
    "# Ordered upstream Copilot model IDs. The first is the default.",
    "models:",
    ...config.models.map((id) => `  - ${id}`),
    "",
  ].join("\n")

const resolveConfig = (raw: Record<string, unknown>): AppConfig => ({
  apiKey: normalizeApiKey(raw.apiKey) ?? defaultConfig.apiKey,
  captureFailures: normalizeBoolean(raw.captureFailures, "captureFailures") ?? defaultConfig.captureFailures,
  copilotBaseUrl: normalizeCopilotBaseUrl(
    normalizeRequiredString(raw.copilotBaseUrl, "copilotBaseUrl"),
  ) ?? defaultConfig.copilotBaseUrl,
  host: normalizeRequiredString(raw.host, "host") ?? defaultConfig.host,
  logLevel: normalizeLogLevel(raw.logLevel) ?? defaultConfig.logLevel,
  logRetentionDays: normalizeInteger(raw.logRetentionDays, "logRetentionDays", 1)
    ?? defaultConfig.logRetentionDays,
  models: raw.models === undefined ? [...defaultConfig.models] : normalizeModels(raw.models),
  port: normalizeInteger(raw.port, "port", 1, 65_535) ?? defaultConfig.port,
  statusIcon: normalizeBoolean(raw.statusIcon, "statusIcon") ?? defaultConfig.statusIcon,
  statusIconFailurePercent: normalizeInteger(raw.statusIconFailurePercent, "statusIconFailurePercent", 1, 100)
    ?? defaultConfig.statusIconFailurePercent,
  thinkEffort: normalizeThinkEffort(raw.thinkEffort) ?? defaultConfig.thinkEffort,
  updateCheck: normalizeBoolean(raw.updateCheck, "updateCheck") ?? defaultConfig.updateCheck,
  upstreamTimeoutSeconds: normalizeUpstreamTimeoutSeconds(raw.upstreamTimeoutSeconds)
    ?? defaultConfig.upstreamTimeoutSeconds,
  youngGenerationMiB: normalizeInteger(raw.youngGenerationMiB, "youngGenerationMiB", 0, 64)
    ?? defaultConfig.youngGenerationMiB,
  webSearchBackend: normalizeString(raw.webSearchBackend),
  upstreamProxy: normalizeUpstreamProxy(raw.upstreamProxy),
  claudeUpstreamApi: normalizeClaudeUpstreamApi(raw.claudeUpstreamApi) ?? defaultConfig.claudeUpstreamApi,
  dailyBudgetUsd: normalizeDailyBudgetUsd(raw.dailyBudgetUsd),
})

// Replace the first old field with the list. A validated old scalar cannot contain a literal
// hash, so any hash on those lines starts an operator comment; keep it as a standalone note.
const convertOldFields = (text: string, oldLines: number[], models: string[]): string => {
  const bom = text.startsWith("﻿") ? "﻿" : ""
  const lines = text.slice(bom.length).split(/(?<=\n)/)
  const newline = text.includes("\r\n") ? "\r\n" : "\n"
  for (const index of oldLines) {
    const line = lines[index]
    const ending = /\r?\n$/.exec(line)?.[0] ?? ""
    const comment = /#[^\r\n]*/.exec(line)?.[0]
    const replacement = index === oldLines[0] ? ["models:", ...models.map((id) => `  - ${id}`)] : []
    if (comment !== undefined) {
      replacement.push(comment)
    }

    lines[index] = replacement.length ? replacement.join(newline) + ending : ""
  }

  const edited = bom + lines.join("")
  return text.endsWith("\n") ? edited : edited.replace(/\r?\n$/, "")
}

const publishConfig = async (snapshot: FileSnapshot, edited: string, converting: boolean): Promise<string | undefined> => {
  let backup: string | undefined
  if (converting) {
    const { saveFirstOriginal } = await import("./first-original")
    await assertFileSnapshotUnchanged(snapshot)
    backup = await saveFirstOriginal(snapshot)
  }

  await writeFileSnapshot(snapshot, edited)
  return backup
}

export async function readAppConfig(onConverted?: (backup: string, config: AppConfig) => void): Promise<AppConfig> {
  const snapshot = await readFileSnapshot(paths.configPath)
  const document = snapshot.raw ?? await readDefaultConfigTemplate()
  const oldLines: number[] = []
  const raw = parseConfigYaml(document, undefined, oldLines)
  const config = resolveConfig(raw)
  const converting = oldLines.length > 0
  const text = converting ? convertOldFields(document, oldLines, config.models) : document
  const content = text ? materializeMissingKeys(text, raw, config) : serializeConfig(config)

  if (content !== snapshot.raw) {
    const backup = await publishConfig(snapshot, content, converting)
    if (backup) {
      onConverted?.(backup, config)
    }
  }

  return config
}

/**
 * Reads and resolves config.yaml without creating, completing or rewriting it, for a command that
 * writes no file, such as `usage`. Returns undefined when there is no config.yaml; unlike
 * readAppConfig, it does not read the default template. An invalid
 * file throws the error readAppConfig would.
 */
export const readExistingAppConfig = async (): Promise<AppConfig | undefined> => {
  const snapshot = await readFileSnapshot(paths.configPath)
  if (snapshot.raw === null) {
    return undefined
  }

  return resolveConfig(parseConfigYaml(snapshot.raw))
}

interface SelectionDocument {
  config: AppConfig
  snapshot: FileSnapshot
}

// Capture the expected bytes and identity before prompting. Cancellation has no disk effects.
export const readSelectionDocument = async (): Promise<SelectionDocument> => {
  const snapshot = await readFileSnapshot(paths.configPath)
  return { snapshot, config: resolveConfig(parseConfigYaml(snapshot.raw ?? "")) }
}

const editModelList = (text: string, models: string[], raw: Record<string, unknown>, itemLines: number[]): string => {
  const newline = text.includes("\r\n") ? "\r\n" : "\n"
  const ending = text.endsWith("\n") ? newline : ""
  if (!itemLines.length) {
    const separator = text && !ending ? newline : ""
    return text + separator + "models:" + newline + models.map((id) => `  - ${id}`).join(newline) + ending
  }

  // Keep the original spelling, spacing and inline note of every unchanged item. Splice only
  // the scalar tokens that change. Even a removed item's comment survives as a standalone note.
  const previous = normalizeModels(raw.models)
  const lines = text.split(/(?<=\n)/)
  for (const [position, index] of itemLines.entries()) {
    if (models[position] === previous[position]) {
      continue
    }

    const line = lines[index]
    const prefix = /^ *- +/.exec(line)![0]
    const suffix = /[ \t]*(?:#.*)?(?:\r?\n)?$/.exec(line)![0]
    if (position < models.length) {
      lines[index] = prefix + models[position] + suffix
    } else {
      const note = suffix.indexOf("#")
      lines[index] = note === -1 ? "" : prefix.slice(0, prefix.indexOf("-")) + suffix.slice(note)
    }
  }

  if (models.length > itemLines.length) {
    const last = itemLines[itemLines.length - 1]
    const prefix = /^ *- +/.exec(lines[last])![0]
    const extra = models.slice(itemLines.length).map((id) => prefix + id).join(newline)
    const separator = lines[last].endsWith("\n") ? "" : newline
    lines[last] += separator + extra + (last < lines.length - 1 ? newline : ending)
  }

  const edited = lines.join("")
  return !ending && edited.endsWith("\n") ? edited.replace(/\r?\n$/, "") : edited
}

export const writeModelSelection = async (document: SelectionDocument, values: readonly string[]): Promise<string | undefined> => {
  const models = normalizeModels(values)
  const { snapshot } = document
  const text = snapshot.raw ?? await readDefaultConfigTemplate()
  const oldLines: number[] = []
  const itemLines: number[] = []
  const raw = parseConfigYaml(text, itemLines, oldLines)
  if (oldLines.length) {
    // Validate retained settings too, before saving an original or publishing the selected IDs.
    resolveConfig(raw)
    return publishConfig(snapshot, convertOldFields(text, oldLines, models), true)
  }

  const edited = snapshot.raw === null && !text
    ? serializeConfig({ ...defaultConfig, models })
    : editModelList(text, models, raw, itemLines)
  if (edited === snapshot.raw) {
    await assertFileSnapshotUnchanged(snapshot)
    return
  }

  return publishConfig(snapshot, edited, false)
}

// A reload failure the watcher has reported. snapshot is undefined when the file could not
// be read at all.
interface ReloadFailure {
  reason: string
  snapshot: FileSnapshot | undefined
}

const isSameFailure = (
  reported: ReloadFailure | undefined,
  reason: string,
  snapshot: FileSnapshot | undefined,
): boolean => {
  if (!reported || reported.reason !== reason) {
    return false
  }

  if (!reported.snapshot || !snapshot) {
    return reported.snapshot === snapshot
  }

  return sameFileSnapshot(reported.snapshot, snapshot)
}

// One read of the config file for a reload. Returns undefined when the file changed while it was
// read: that is a save in progress, not a failure, and the next tick reads the newer file.
const readConfigSnapshot = async (): Promise<FileSnapshot | undefined> => {
  try {
    return await readFileSnapshot(paths.configPath)
  } catch (error) {
    if (error instanceof FileConflictError) {
      return undefined
    }

    throw error
  }
}

export const watchAppConfig = (
  onReload: (config: AppConfig) => void,
): ReturnType<typeof setInterval> => {
  let lastSnapshot: FileSnapshot | undefined
  // The watcher retries an unchanged invalid file every tick. Logging every retry added one
  // identical error per second, so each pair of file snapshot and reason is logged once.
  let reportedFailure: ReloadFailure | undefined
  // setInterval does not wait for an async callback, so this keeps a slow reload from overlapping
  // the next tick.
  let reloading = false

  const timer = setInterval(async () => {
    if (reloading) {
      return
    }

    reloading = true
    let snapshot: FileSnapshot | undefined
    try {
      snapshot = await readConfigSnapshot()
      if (!snapshot) {
        return
      }

      if (lastSnapshot && sameFileSnapshot(lastSnapshot, snapshot)) {
        // A clean read of the applied file ends any failure logged since it was applied.
        reportedFailure = undefined
        return
      }

      if (snapshot.raw === null) {
        throw new Error("Config file is missing")
      }

      const oldLines: number[] = []
      const raw = parseConfigYaml(snapshot.raw, undefined, oldLines)
      if (oldLines.length) {
        throw new ConfigValidationError("The old config format requires a restart or confirmed save to convert")
      }

      // Removing even an optional-but-materialized field during an editor save
      // is not permission to restore its default or change the live backend.
      if (configKeys.some((key) => !Object.hasOwn(raw, key))) {
        throw new Error("Config reload requires every materialized key")
      }

      const config = resolveConfig(raw)

      // A save that lands while this one is being validated is picked up on the next tick.
      const current = await readConfigSnapshot()
      if (!current || !sameFileSnapshot(snapshot, current)) {
        return
      }

      onReload(config)

      // Failed verification or application must remain retryable without a new edit.
      lastSnapshot = snapshot
      reportedFailure = undefined
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (isSameFailure(reportedFailure, reason, snapshot)) {
        return
      }

      reportedFailure = { reason, snapshot }
      // Validation messages name a key, a line or a rule and never repeat a value, because a value
      // typed under the wrong key can be a credential. terminalText also drops C1 controls.
      const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`
      log.error(terminalText(
        `Could not reload config (${paths.configPath}): ${sentence} Keeping the previous runtime settings.`,
      ))
    } finally {
      reloading = false
    }
  }, 1000)

  // Unref'd, so the watcher alone does not keep the process running.
  if (typeof timer.unref === "function") {
    timer.unref()
  }

  return timer
}

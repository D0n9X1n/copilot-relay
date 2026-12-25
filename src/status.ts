// `copilot-relay status`: report whether a relay is running, and whether it works.

import { defineCommand } from "citty"
import type { Agent, RequestInit } from "undici"

import type { AppConfig } from "~/lib/app-config"
import { findMissingProgram, readBackgroundJob, type JobState } from "~/lib/background-job"

import { readSelectionDocument } from "~/lib/app-config"
import { statusProbeMaxTokens, statusProbePrompt } from "~/claude/initiator"
import { getRelayBaseUrl } from "~/lib/address"
import { setupTargets, type SetupTarget } from "~/lib/client-setup"
import { readClientStatus, type ClientDiskState, type ClientStatusReport } from "./lib/client-status"
import { readSetupSelection, type SetupSelectionState } from "~/lib/setup-receipt"
import { readProxyConfig } from "~/lib/config"
import { findRelayOnPort, RelayInspectionError } from "~/lib/lifecycle"
import { registerLogSecret, scrubLogSecrets, setLogLevel } from "~/lib/log"
import { getLogPath, homeRelative, paths } from "~/lib/paths"
import {
  formatUpstreamProxyForDisplay,
  formatUrlForDisplay,
  registerSensitiveOrigin,
  sanitizeTerminalString,
  scrubSensitiveUrls,
} from "~/lib/redact"
import { readRecentRequests, type FailureCause, type RecentRequests } from "~/lib/recent-requests"
import { loadUndici } from "~/lib/undici"
import { formatUsd } from "~/lib/usage-report"
import { readCostToday } from "~/lib/usage-totals"
import { findNewerVersion, npmRegistry } from "~/lib/update-check"
import { appVersion } from "~/lib/version"
import { boldText, colorEnabled, colorText, displayWidth, heading, mark, printableCell, unicodeEnabled, withoutHiddenCharacters, wrapText } from "~/lib/terminal"
import type { MarkState, TerminalTone } from "~/lib/terminal"

/**
 * Exit codes, so `status` is usable in a health check or a script.
 *
 * 2 is distinct from 1 on purpose: "not running" and "running but broken" call
 * for different responses - restart the service versus re-authenticate.
 *
 * A failed health probe is a 2, not a 0. Printing FAILED while exiting 0 would
 * make every scripted caller treat an unreachable relay as fine.
 */
const exitCodes = {
  notRunning: 1,
  notUsable: 2,
  running: 0,
} as const

const localProbeTimeoutMs = 5_000
// Generous: a real Copilot round trip, not a local socket check.
const deepProbeTimeoutMs = 60_000

interface ProbeResult {
  detail?: string
  ms?: number
  ok: boolean
}

/**
 * The resolved config as `status` reports it.
 *
 * Derived from AppConfig rather than restated, so a new config key cannot be
 * added without this type following it automatically. Deliberate differences:
 *
 * `webSearchBackend`, `upstreamProxy` and `dailyBudgetUsd` are null rather than undefined when
 * unset. JSON.stringify drops undefined properties, so leaving them optional
 * would make `status --json` omit those keys on a default install but emit
 * them on a customized one; anything parsing that deserves a stable key set.
 *
 * `copilotBaseUrl` is the display form, not the raw value. It is user-supplied
 * and may legitimately carry a credential in its path, and `status` output is
 * what a user pastes into a bug report. Mapped here rather than at each render
 * site so the text block and `--json` cannot disagree about it.
 *
 * `apiKey` is never the key itself: `[redacted]` when one is set, empty when
 * none is. For the same reason, and mapped here for the same reason.
 *
 * `upstreamProxy` is the display form too: a proxy URL can carry a user name
 * and password, so only its origin is shown.
 */
type StatusConfig = Omit<AppConfig, "dailyBudgetUsd" | "upstreamProxy" | "webSearchBackend"> & {
  dailyBudgetUsd: number | null
  upstreamProxy: string | null
  webSearchBackend: string | null
}

export const toStatusConfig = (config: AppConfig): StatusConfig => ({
  ...config,
  apiKey: config.apiKey ? "[redacted]" : "",
  copilotBaseUrl: formatUrlForDisplay(config.copilotBaseUrl),
  upstreamProxy: config.upstreamProxy === undefined ? null : formatUpstreamProxyForDisplay(config.upstreamProxy),
  webSearchBackend: config.webSearchBackend ?? null,
  claudeUpstreamApi: config.claudeUpstreamApi ?? "auto",
  dailyBudgetUsd: config.dailyBudgetUsd ?? null,
})

export interface RelayStatus {
  /** The job `start --background` made; absent when there is none. */
  background?: JobState & { missing?: string }
  baseUrl?: string
  clientSetup: ClientStatusReport
  /**
   * Every key readAppConfig() resolved — not the two that happened to fit in a
   * parenthetical. These are the values on disk; see renderConfig for why that
   * distinction is printed rather than assumed.
   */
  config: StatusConfig
  configPath: string
  /** Today's estimated cost; null when it cannot be read. Set while running, with a daily budget. */
  costTodayUsd?: number | null
  /**
   * The version the running daemon reports about itself, which is not
   * necessarily `version` — that one is whichever CLI was invoked. Undefined
   * when nothing is running, or when the daemon predates version reporting.
   */
  daemonVersion?: string
  deep?: ProbeResult
  health?: ProbeResult
  logPath: string
  logLevel: string
  models?: Array<string>
  pid?: number
  port?: number
  /** The last hour's client requests, from the log; null when it could not be read. Set while running. */
  recent?: RecentRequests | null
  running: boolean
  setup: Record<string, SetupSelectionState>
  startedAt?: string
  thinkEffort: string
  /** What npm offers, when that is newer than this CLI. */
  update?: { version: string }
  /** The CLI binary being invoked. Says nothing about what is serving. */
  version: string
}

/**
 * True when the daemon is serving a different build than the invoked CLI.
 *
 * Pure and exported because it drives both the rendered warning and the
 * deliberate decision to leave the exit code at 0; both deserve direct
 * coverage. Undefined daemonVersion is not a mismatch - unknown is not
 * different, and claiming otherwise would warn on every pre-v0.3.1 daemon.
 */
export const hasVersionMismatch = (status: RelayStatus): boolean =>
  status.running
  && status.daemonVersion !== undefined
  && status.daemonVersion !== status.version

/**
 * Status to exit code. Pure, because this mapping is the contract every
 * scripted caller depends on and deserves direct coverage.
 *
 * 0 requires a live process *and* a passing health probe. Printing FAILED while
 * exiting 0 would make every scripted caller treat an unreachable relay as
 * fine.
 *
 * A version mismatch stays 0 on purpose. The relay works; it is just not
 * the build that was installed. Mapping it to 2 would overstate it and break
 * every scripted caller that treats non-zero as broken. It is surfaced in the
 * text instead.
 */
export const resolveExitCode = (status: RelayStatus): number => {
  if (!status.running) {
    return exitCodes.notRunning
  }

  if (!status.health?.ok) {
    return exitCodes.notUsable
  }

  if (status.deep && !status.deep.ok) {
    return exitCodes.notUsable
  }

  return exitCodes.running
}

const formatUptime = (startedAt: string | undefined): string => {
  if (!startedAt) {
    return "unknown"
  }

  const started = Date.parse(startedAt)
  if (Number.isNaN(started)) {
    return "unknown"
  }

  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000))
  if (seconds < 60) {
    return `${seconds}s`
  }

  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m`
  }

  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
  }

  return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3600)}h`
}

/**
 * Every config key with its position in the block, in config.default.yaml order
 * rather than alphabetical so it reads like the file it was resolved from.
 *
 * A Record keyed by StatusConfig rather than an array of keys: an array only
 * checks that each entry *is* a key, so a new config key would type-check
 * while silently never appearing in `status` — the exact failure this command
 * exists to prevent. Keyed this way, adding one fails the build here.
 */
const configRowOrder: Record<keyof StatusConfig, number> = {
  host: 0,
  port: 1,
  apiKey: 2,
  copilotBaseUrl: 3,
  upstreamProxy: 4,
  logLevel: 5,
  logRetentionDays: 6,
  thinkEffort: 7,
  upstreamTimeoutSeconds: 8,
  youngGenerationMiB: 9,
  webSearchBackend: 10,
  models: 11,
  claudeUpstreamApi: 12,
  captureFailures: 13,
  updateCheck: 14,
  dailyBudgetUsd: 15,
}

const configRowKeys = (
  Object.keys(configRowOrder) as Array<keyof StatusConfig>
).sort((a, b) => configRowOrder[a] - configRowOrder[b])

// What an unset optional key means. A blank value would be indistinguishable
// from a bug that dropped it.
const unsetConfigText: Partial<Record<keyof StatusConfig, string>> = {
  apiKey: "(unset — clients need no key)",
  upstreamProxy: "(unset — connects directly)",
  webSearchBackend: "(unset — first eligible selected Responses model)",
  dailyBudgetUsd: "(unset — no daily budget)",
}

/**
 * The resolved config, one key per line.
 *
 * These are the values on disk. That is not the same question as "what is the
 * running daemon honouring", and the footnote says so rather than leaving it
 * implied: applyRuntimeConfig() in start.ts neither rebinds the listening socket when host or port changes
 * nor rebuilds the upstream dispatcher when upstreamProxy changes; it
 * hot-reloads the rest. Printing every key without that line would imply a
 * live daemon had read values it has not.
 *
 * Only shown when running, because with nothing up every value applies at the
 * next start and the note would be noise.
 */
const renderConfig = (
  config: StatusConfig,
  running: boolean,
  color = false,
): Array<string> => {
  const lines = configRowKeys.map((key) => {
    const value = config[key]
    const unset = value === null || value === "" ? unsetConfigText[key] : undefined

    // Every value is user-supplied and lands on a terminal unescaped. Raw
    // control bytes could clear the line and paint status rows the relay never
    // produced, so no config value is trusted to be printable. An unset key's
    // fixed text is the relay's own and muted, so set values stand out.
    const text = Array.isArray(value) ? value.join(", ") : String(value)
    const rendered = unset === undefined ? sanitizeTerminalString(text) : colorText(unset, "muted", color)
    return `    ${key.padEnd(24)}${rendered}`
  })

  // A footnote, muted so the values above it stay what the eye lands on.
  if (running) {
    lines.push(
      `    ${colorText("host, port, upstreamProxy and youngGenerationMiB take effect", "muted", color)}`,
      `    ${colorText("on restart; the rest hot-reload.", "muted", color)}`,
    )
  }

  return lines
}

// A state row: a mark that carries the state without color, the label, then the value. Color only
// emphasizes the leading word of the value.
const stateRow = (
  state: MarkState,
  label: string,
  word: string,
  rest: string,
  tone: TerminalTone,
  color: boolean,
  unicode: boolean,
): string => {
  // A detail in parentheses right after the word, such as a pid or a latency, is muted so the state
  // word leads; any description after it stays plain.
  const parenthesized = /^ (\([^()]*\))(.*)$/.exec(rest)
  const detail = parenthesized === null ? rest : ` ${colorText(parenthesized[1], "muted", color)}${parenthesized[2]}`
  return `  ${mark(state, unicode)} ${label.padEnd(9)} ${colorText(word, tone, color)}${detail}`
}

// Paths and versions come from a pid file and config another process wrote, so each is cleaned of
// controls, secrets and sensitive URLs before it is laid out. JSON keeps the full paths.
const filesBlock = (status: RelayStatus, color: boolean): Array<string> => [
  boldText("Files", color),
  `    ${"log".padEnd(10)}${printableCell(homeRelative(status.logPath))}`,
  `    ${"config".padEnd(10)}${printableCell(homeRelative(status.configPath))}`,
]

const clientNames: Record<SetupTarget, string> = {
  "claude-code-cli": "Claude Code CLI", "claude-code-app": "Claude Desktop", "codex-cli": "Codex CLI",
  "codex-app": "Codex app", "copilot-cli": "Copilot CLI", "copilot-app": "GitHub Copilot app",
}

// A check describes files or the last setup outcome, never whether a running client uses them.
const diskChecks: Record<ClientDiskState, [MarkState, string]> = {
  match: ["ok", "Files match setup"], changed: ["warn", "Changed since setup"], missing: ["warn", "File missing"],
  unreadable: ["fail", "Could not read settings"], "profile-changed": ["warn", "Profile changed"],
  "selection-changed": ["warn", "Relay settings changed"], unverified: ["warn", "Not verified"],
  "import-ready": ["warn", "Ready to import"], "in-app": ["warn", "Check in app"],
  overridden: ["warn", "Overridden"], failed: ["fail", "Setup failed"],
}
const checkTones: Record<MarkState, TerminalTone> = { ok: "good", warn: "warning", fail: "bad", off: "muted" }

const setupBlock = (report: ClientStatusReport, color: boolean, unicode: boolean, width: number): string[] => {
  const lines = [boldText("Selected clients", color)]
  const detail = (text: string, tone: TerminalTone, indent = "  ") => {
    lines.push(...wrapText(text, Math.max(1, width - indent.length)).map((part) => indent + colorText(part, tone, color)))
  }

  if (report.choice === "unreadable") {
    detail(`${mark("fail", unicode)} Could not read saved client selection.`, "bad")
    detail("Check ~/.copilot-relay/client-picks.json.", "muted")
    return lines
  }

  if (report.choice === "unrecorded") {
    detail("No client selection saved.", "muted")
    if (report.previous.length) {
      detail(`Previously set up: ${report.previous.map((target) => clientNames[target]).join(", ")}`, "muted")
    }

    detail("To choose clients, run:", "muted")
    lines.push(`  ${boldText("copilot-relay setup", color)}`)
    return lines
  }

  if (!report.picked.length) {
    detail("No clients selected.", "muted")
  }

  for (const { target, state } of report.picked) {
    const name = `[x] ${clientNames[target]}`
    const [kind, label] = diskChecks[state]
    const check = `${mark(kind, unicode)} ${label}`
    if (displayWidth(`  ${name}  ${check}`) <= width) {
      lines.push(`  ${colorText(name, "good", color)}  ${colorText(check, checkTones[kind], color)}`)
    } else {
      detail(name, "good")
      detail(check, checkTones[kind], "    ")
    }
  }

  const states = report.picked.map(({ state }) => state)
  if (states.includes("changed")) {
    detail("Review changed settings.", "muted")
  }

  const retry = report.picked.filter(({ state }) => ["missing", "profile-changed", "selection-changed", "unverified", "failed"].includes(state))
  if (states.includes("unreadable")) {
    detail("Check file permissions and syntax for the unreadable settings.", "muted")
  } else if (retry.length) {
    detail("To review setup, run:", "muted")
    const command = `copilot-relay setup ${retry.map(({ target }) => target).join(" ")}`
    lines.push(...wrapText(command, Math.max(1, width - 2)).map((part) => `  ${boldText(part, color)}`))
  } else if (states.includes("overridden")) {
    detail("Check which client settings take precedence.", "muted")
  }

  if (report.unpicked.length) {
    lines.push("", boldText("Not selected", color))
    const names = report.unpicked.map((target) => clientNames[target])
    const list = names.join(", ")
    for (const row of displayWidth(list) + 2 <= width ? [list] : names) {
      detail(row, "muted")
    }
  }

  return lines
}

const backgroundRow = (job: NonNullable<RelayStatus["background"]>, color: boolean, unicode: boolean): string => {
  if (job.missing !== undefined) {
    return stateRow("fail", "login job", "broken", ` — ${printableCell(job.missing)} is gone; run copilot-relay restart`, "bad", color, unicode)
  }

  const failed = !job.running && job.lastExit !== undefined && job.lastExit !== "exit 0"
  return stateRow(failed ? "warn" : "ok", "login job", "on", job.lastExit === undefined ? "" : ` (last ended: ${job.lastExit})`, failed ? "warning" : "good", color, unicode)
}

const budgetRows = ({ config, costTodayUsd }: RelayStatus, color: boolean, unicode: boolean): Array<string> => {
  const budget = config.dailyBudgetUsd
  if (budget === null || costTodayUsd === undefined) {
    return []
  }

  if (costTodayUsd === null) {
    return [stateRow("off", "budget", "unknown", " (could not read usage.json)", "muted", color, unicode)]
  }

  const isAbove = costTodayUsd > budget
  const detail = ` estimated today, ${isAbove ? "above" : "within"} dailyBudgetUsd $${budget}`
  return [stateRow(isAbove ? "warn" : "ok", "budget", formatUsd(costTodayUsd, unicode), detail, isAbove ? "warning" : "good", color, unicode)]
}

const updateRows = ({ update }: RelayStatus, color: boolean, unicode: boolean): Array<string> =>
  update ?
    [stateRow("warn", "update", update.version, " is available: npm install -g copilot-relay@latest", "warning", color, unicode)]
  : []

const causeText: Record<FailureCause, string> = {
  network: "network", upstream5xx: "upstream 5xx", rateLimit: "rate limit", refused: "refused locally", other: "other",
}

const recentRow = ({ logLevel, recent }: RelayStatus, color: boolean, unicode: boolean): string => {
  if (!recent) {
    const reason = logLevel === "error" ? "logLevel error records no requests" : "could not read the log"
    return stateRow("off", "recent", "unknown", ` (${reason})`, "muted", color, unicode)
  }

  if (recent.requests === 0) {
    return stateRow("off", "recent", "no requests", " in the last hour", "muted", color, unicode)
  }

  const requests = `${recent.requests} request${recent.requests === 1 ? "" : "s"}`
  if (recent.failed === 0) {
    return stateRow("ok", "recent", requests, ", none failed", "good", color, unicode)
  }

  const causes = Object.entries(recent.causes) as Array<[FailureCause, number]>
  const [cause] = causes.reduce((most, next) => next[1] > most[1] ? next : most)
  return stateRow("warn", "recent", `${requests}, ${recent.failed} failed`, ` (${causeText[cause]})`, "warning", color, unicode)
}

/**
 * Pure state-to-lines mapping, kept free of IO so it can be tested directly
 * without spawning a relay or opening a socket.
 *
 * The answer comes first: a heading with the build and address, then one marked row per question
 * (is the process up, does it answer, does Copilot answer through it, did recent requests fail,
 * which build serves, which models it offers). Paths and the resolved config follow under their own
 * headings.
 */
export const renderStatus = (status: RelayStatus, color = false, unicode = unicodeEnabled(), width = 80): Array<string> => {
  if (!status.running) {
    return [
      heading(`copilot-relay ${status.version}`, undefined, color, unicode),
      "",
      stateRow("off", "process", "not running", "", "warning", color, unicode),
      ...(status.background ? [backgroundRow(status.background, color, unicode)] : []),
      ...updateRows(status, color, unicode),
      "",
      ...filesBlock(status, color),
      "",
      boldText("Config", color),
      ...renderConfig(status.config, false, color),
      "",
      ...setupBlock(status.clientSetup, color, unicode, width),
      "",
      `Start it with: ${boldText("copilot-relay start", color)}`,
    ]
  }

  const lines = [
    heading(`copilot-relay ${status.version}`, status.baseUrl, color, unicode),
    "",
    stateRow("ok", "process", "running", ` (pid ${status.pid}, up ${formatUptime(status.startedAt)})`, "good", color, unicode),
  ]

  if (status.background) {
    lines.push(backgroundRow(status.background, color, unicode))
  }

  // Probe details quote what the relay or fetch answered, so each is cleaned of controls, secrets
  // and sensitive URLs before it is placed in a row. JSON keeps the detail as it was.
  const health = status.health
  lines.push(
    health?.ok ?
      stateRow("ok", "health", "ok", ` (${health.ms}ms)`, "good", color, unicode)
    : stateRow("fail", "health", "FAILED", health?.detail ? ` — ${printableCell(health.detail)}` : "", "bad", color, unicode),
  )

  // Only /v1/messages proves the relay can serve Claude Code; health and models pass on a relay
  // whose Copilot token expired an hour ago, so an unchecked upstream says so.
  if (status.deep?.ok) {
    lines.push(stateRow("ok", "upstream", "ok", ` (${status.deep.ms}ms) — ${printableCell(status.deep.detail ?? "end-to-end Copilot round trip")}`, "good", color, unicode))
  } else if (status.deep) {
    lines.push(stateRow("fail", "upstream", "FAILED", status.deep.detail ? ` — ${printableCell(status.deep.detail)}` : "", "bad", color, unicode))
  } else {
    lines.push(stateRow("off", "upstream", "not checked", " (use --deep)", "muted", color, unicode))
  }

  lines.push(recentRow(status, color, unicode), ...budgetRows(status, color, unicode))

  // The heading names the installed build. A version row appears only when the daemon serves another
  // build, or does not say which: then the heading alone would not answer whether an upgrade landed.
  if (status.daemonVersion === undefined) {
    lines.push(stateRow("off", "version", "unknown", " (restart to report it)", "muted", color, unicode))
  } else if (hasVersionMismatch(status)) {
    lines.push(stateRow("warn", "version", printableCell(status.daemonVersion), ` — ${colorText("MISMATCH", "warning", color)}, ${status.version} is installed`, "warning", color, unicode))
  }

  lines.push(
    status.models?.length ?
      stateRow("ok", "models", status.models.map(printableCell).join(", "), "", "good", color, unicode)
    : stateRow("warn", "models", "unavailable", "", "warning", color, unicode),
  )

  lines.push(...updateRows(status, color, unicode), "", ...filesBlock(status, color), "", boldText("Config", color), ...renderConfig(status.config, true, color), "", ...setupBlock(status.clientSetup, color, unicode, width))

  if (status.health?.ok && status.deep && !status.deep.ok) {
    lines.push(
      "",
      "The relay is listening but cannot reach Copilot.",
      `Try: ${boldText("copilot-relay auth", color)}`,
    )
  }

  // A mismatch is nearly always an upgrade that installed but never restarted, so the next step is
  // named rather than left to be inferred.
  if (hasVersionMismatch(status)) {
    lines.push(
      "",
      `The running relay is ${printableCell(status.daemonVersion ?? "")}; ${status.version} is installed.`,
      `Restart it to serve the installed version: ${boldText("copilot-relay restart", color)}`,
    )
  }

  return lines
}

let relayAgent: Agent | undefined

/**
 * How the probes reach the relay's own listener: undici's fetch with a direct Agent of their own,
 * never the global dispatcher and never the upstream one. With NODE_USE_ENV_PROXY=1, Node's fetch
 * sends even a request to localhost through HTTP_PROXY unless NO_PROXY exempts it, so through a
 * proxy that refuses, status would report a healthy relay as unusable. upstreamProxy is for
 * Copilot and GitHub, not for this machine.
 *
 * An object, so a test can replace fetch.
 */
export const relayListener = {
  fetch: (url: string, init: RequestInit) => {
    const undici = loadUndici()
    relayAgent ??= new undici.Agent()
    return undici.fetch(url, { ...init, dispatcher: relayAgent })
  },
}

const probe = async (
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ body: unknown; ms: number; ok: boolean; status: number }> => {
  const started = performance.now()
  const response = await relayListener.fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = (await response.json().catch(() => undefined)) as unknown

  return {
    body,
    ms: Math.round(performance.now() - started),
    ok: response.ok,
    status: response.status,
  }
}

const describeError = (error: unknown): string => {
  if (error instanceof Error) {
    // AbortSignal.timeout() rejects fetch with a DOMException named TimeoutError.
    return error.name === "TimeoutError" ? "timed out" : error.message
  }

  return String(error)
}

/**
 * Probes /healthz, which also reports the daemon's own version.
 *
 * The version rides along on a probe `status` already makes, so asking what is
 * running costs nothing extra. Absent for a daemon older than v0.3.1, which is
 * itself informative, so it stays optional rather than defaulting to the
 * caller's version - that substitution is the bug.
 */
export const checkHealth = async (
  baseUrl: string,
): Promise<{ result: ProbeResult; version?: string }> => {
  try {
    const probeResult = await probe(`${baseUrl}/healthz`, {}, localProbeTimeoutMs)
    const version = (probeResult.body as { version?: unknown } | undefined)
      ?.version

    return {
      result:
        probeResult.ok ?
          { ms: probeResult.ms, ok: true }
        : { detail: `http ${probeResult.status}`, ms: probeResult.ms, ok: false },
      ...(typeof version === "string" && version ? { version } : {}),
    }
  } catch (error) {
    return { result: { detail: describeError(error), ok: false } }
  }
}

// The relay's apiKey, for a probe of a route it protects. /healthz is open, so
// only the /v1 probes send it.
const relayKeyHeaders = (apiKey: string): Record<string, string> =>
  apiKey ? { "x-api-key": apiKey } : {}

export const readModels = async (baseUrl: string, apiKey: string): Promise<Array<string>> => {
  try {
    const result = await probe(`${baseUrl}/v1/models`, { headers: relayKeyHeaders(apiKey) }, localProbeTimeoutMs)
    const data = (result.body as { data?: Array<{ id?: string }> } | undefined)?.data

    return Array.isArray(data) ?
        data.flatMap((model) => (typeof model.id === "string" ? [model.id] : []))
      : []
  } catch {
    return []
  }
}

/**
 * Layer 3: a real request through Copilot.
 *
 * Opt-in because it spends tokens. It is the only check that exercises token
 * refresh, the upstream call, and translation back to Claude shape.
 */
export const checkDeep = async (
  baseUrl: string,
  model: string,
  apiKey: string,
): Promise<ProbeResult> => {
  try {
    const result = await probe(
      `${baseUrl}/v1/messages`,
      {
        body: JSON.stringify({
          max_tokens: statusProbeMaxTokens,
          messages: [{ content: statusProbePrompt, role: "user" }],
          model,
        }),
        headers: {
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          ...relayKeyHeaders(apiKey),
        },
        method: "POST",
      },
      deepProbeTimeoutMs,
    )

    if (!result.ok) {
      const message = (
        result.body as { error?: { message?: string } } | undefined
      )?.error?.message

      return {
        detail: message ? `http ${result.status}: ${message}` : `http ${result.status}`,
        ms: result.ms,
        ok: false,
      }
    }

    const body = result.body as {
      content?: unknown
      role?: unknown
      stop_reason?: unknown
      type?: unknown
      usage?: { output_tokens?: unknown }
    } | undefined

    if (Array.isArray(body?.content)) {
      if (body.content.length > 0) {
        return { ms: result.ms, ok: true }
      }

      // Reasoning can consume the probe's entire budget before visible text.
      if (
        body.type === "message"
        && body.role === "assistant"
        && body.stop_reason === "max_tokens"
        && typeof body.usage?.output_tokens === "number"
        && Number.isFinite(body.usage.output_tokens)
        && body.usage.output_tokens > 0
      ) {
        return {
          detail: "output budget exhausted before visible text",
          ms: result.ms,
          ok: true,
        }
      }
    }

    return { detail: "empty response", ms: result.ms, ok: false }
  } catch (error) {
    return { detail: describeError(error), ok: false }
  }
}

class StatusConfigError extends Error {}

export const collectStatus = async (options: {
  deep: boolean
}): Promise<RelayStatus> => {
  const { config: appConfig } = await readSelectionDocument().catch(() => {
    // Do not claim "not running" or probe a guessed port when config is invalid.
    throw new StatusConfigError(`Could not read config at ${paths.configPath}; fix it before checking status.`)
  })

  setLogLevel(appConfig.logLevel)

  // Before any probe runs, so a URL this origin appears in - a fetch failure
  // from checkHealth or checkDeep, which quotes the URL it tried - is already
  // covered by the time it reaches a detail string.
  registerSensitiveOrigin(appConfig.copilotBaseUrl)
  // The /v1 probes below send the relay's apiKey, and the output is scrubbed of it.
  registerLogSecret(appConfig.apiKey)

  const setup = Object.fromEntries(await Promise.all(setupTargets.map(async (target) =>
    [target, await readSetupSelection(target, appConfig.models)] as const
  )))
  // A system that cannot be asked says nothing about the relay, which the probes below check.
  const job = await readBackgroundJob().catch(() => undefined)
  const missing = job && await findMissingProgram()
  const base = {
    ...(job && { background: { ...job, ...(missing !== undefined && { missing }) } }),
    // logLevel and thinkEffort are derived from the same appConfig as `config`,
    // so they cannot drift from it. They predate the config block and something
    // may parse them out of `status --json`, so they stay.
    config: toStatusConfig(appConfig),
    setup,
    clientSetup: await readClientStatus(appConfig, setup),
    configPath: paths.configPath,
    logLevel: appConfig.logLevel,
    logPath: getLogPath(),
    thinkEffort: appConfig.thinkEffort,
    version: appVersion,
  }

  // Scoped to the configured port on purpose. `stop` scans globally so it can
  // clean up strays; `status` was asked about one relay, and reporting a
  // different one is worse than reporting nothing because it looks
  // authoritative.
  const relay = await findRelayOnPort(readProxyConfig(appConfig))
  // Started after the last step that can fail and run beside the probes, so it adds little time.
  const newerVersion = findNewerVersion(appConfig)
  const readUpdate = async (): Promise<Pick<RelayStatus, "update">> => {
    const version = await newerVersion
    return version === undefined ? {} : { update: { version } }
  }

  if (!relay) {
    return { ...base, running: false, ...await readUpdate() }
  }

  // Address comes from the same record as the pid, so the two can never
  // describe different processes. The pid file's port is where the socket is
  // actually bound: hot reload updates config.port without rebinding.
  const baseUrl = getRelayBaseUrl(relay.host, relay.port)

  const health = await checkHealth(baseUrl)
  const models = health.result.ok ? await readModels(baseUrl, appConfig.apiKey) : []
  // An error-level log has no entry for a request that worked, so it cannot say how many there were.
  // Read between the probes, so the time it takes is in neither one's latency.
  const recent = appConfig.logLevel === "error" ? null : await readRecentRequests()
  const deep =
    options.deep && health.result.ok ?
      await checkDeep(baseUrl, models[0] ?? appConfig.models[0], appConfig.apiKey)
    : undefined

  // /healthz first: it is answered by the process itself, so it cannot be
  // stale. The pid file backs it up for a daemon that is up but not yet
  // healthy, which is exactly when the two sources are complementary. Both
  // absent means a daemon older than v0.3.1 — reported as unknown rather than
  // silently filled in with the CLI's version.
  const daemonVersion = health.version ?? relay.version

  return {
    ...base,
    baseUrl,
    ...(daemonVersion ? { daemonVersion } : {}),
    ...(deep ? { deep } : {}),
    health: health.result,
    models,
    pid: relay.pid,
    port: relay.port,
    recent,
    ...(appConfig.dailyBudgetUsd !== undefined && { costTodayUsd: await readCostToday().catch(() => null) }),
    running: true,
    ...(relay.startedAt ? { startedAt: relay.startedAt } : {}),
    ...await readUpdate(),
  }
}

export const status = defineCommand({
  meta: {
    name: "status",
    description: "Show whether copilot-relay is running and reachable.",
  },
  args: {
    deep: {
      description:
        "Also send a real request through Copilot. Proves the relay works end to end; spends a few tokens.",
      type: "boolean",
    },
    json: {
      description: "Emit machine-readable JSON.",
      type: "boolean",
    },
  },
  async run({ args }) {
    let result: RelayStatus
    try {
      result = await collectStatus({ deep: Boolean(args.deep) })
    } catch (error) {
      if (!(error instanceof StatusConfigError) && !(error instanceof RelayInspectionError)) {
        throw error
      }

      const diagnostic = error instanceof RelayInspectionError
        ? "Could not verify relay process state; status is unknown."
        : sanitizeTerminalString(error.message)

      if (args.json) {
        console.log(JSON.stringify({ error: diagnostic, configPath: paths.configPath }))
      } else {
        console.error(diagnostic)
      }

      process.exitCode = exitCodes.notUsable
      return
    }

    // stdout, not the logger: this is the command's output, and routing it
    // through the logger would write a log line every time it is polled.
    //
    // Scrubbed as a whole rather than field by field. toStatusConfig already
    // handles the copilotBaseUrl row, but a probe failure detail quotes the URL
    // it tried, and those strings come from fetch rather than from config. This
    // is the backstop for every such path, including --deep. Applied to the
    // complete output so legitimate newlines between rows survive.
    // scrubLogSecrets is the same backstop for the apiKey, which toStatusConfig
    // already replaces in the config block. Hidden characters are removed first,
    // keeping colors and newlines, because one inside a value can split the key
    // and keep it from matching.
    if (args.json) {
      console.log(scrubLogSecrets(scrubSensitiveUrls(withoutHiddenCharacters(JSON.stringify(result, null, 2)))))
    } else {
      const lines = renderStatus(result, colorEnabled(), unicodeEnabled(), process.stdout.columns)
      console.log(scrubLogSecrets(scrubSensitiveUrls(withoutHiddenCharacters(lines.join("\n")))))
    }

    // 0 requires both a live process and a passing health probe. A relay that
    // cannot answer /healthz is running but not usable, which is a 2.
    process.exitCode = resolveExitCode(result)

    // A connection attempt or name lookup cut off at the update check's time limit cannot be
    // cancelled, and would keep the process alive for seconds after its answer. The empty write
    // calls back once the output above is written.
    if (npmRegistry.gaveUp()) {
      process.stdout.write("", () => process.exit())
    }
  },
})

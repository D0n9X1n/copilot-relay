import { boldText, displayWidth, mark, printableCell, renderTable, unicodeEnabled, type MarkState, type TableColumn, type TerminalTone } from "./terminal"
import type { RequestDiagnostic } from "./request-trace"

export type ProbeStatus = "PASS" | "FAIL" | "INCOMPLETE" | "SKIPPED" | "NOT_TESTED"

export interface ProbeRow {
  id: string
  status: ProbeStatus
  reported: string
  sent: boolean
  endpoint: string
  routeSource?: string
  advertisedEndpoints?: string
  unknownEndpoints?: number
  latency: number
  detail: string
  maxTokens: number
  effort: string
  unverified: boolean
}

const tones: Record<ProbeStatus, TerminalTone> = {
  PASS: "good",
  FAIL: "bad",
  INCOMPLETE: "warning",
  SKIPPED: "muted",
  NOT_TESTED: "muted",
}

// Every status carries a mark, so it does not depend on color.
const marks: Record<ProbeStatus, MarkState> = {
  PASS: "ok",
  FAIL: "fail",
  INCOMPLETE: "warn",
  SKIPPED: "off",
  NOT_TESTED: "off",
}

// STATUS fits its widest mark and word, "! INCOMPLETE"; TIME fits the six characters probeTime writes.
const statusWidth = 12
const timeWidth = 6

const reasonLabels: Record<string, string> = {
  "completed-text": "Ready",
  "probe-timeout": "Timed out",
  "upstream-timeout-or-HTTP-504": "Upstream timeout (504)",
  "authentication-rejected": "Auth rejected (401)",
  "access-denied": "Access denied (403)",
  "rate-limited": "Rate limited (429)",
  "cancelled": "Cancelled",
  "total-deadline": "Time budget reached",
  "unsupported-model-type": "Not a chat model",
  "unsupported-relay-endpoint": "Unsupported route",
  "no-advertised-endpoint": "No advertised route",
  "protocol-policy-conflict": "Protocol policy conflict",
  "unsupported-api": "Unsupported API",
  "model-not-supported": "Model not supported",
  "unsupported-effort": "Unsupported effort",
  "unsafe-or-noncanonical-id": "Unsupported model ID",
  "upstream-response-failed": "Upstream failed",
  "upstream-response-incomplete": "Incomplete response",
  "malformed-response": "Invalid response",
  "model-mismatch": "Model mismatch",
  "reachable-output-budget-exhausted": "Output limit reached",
  "output-budget-exhausted-usage-unreported": "Output limit reached",
  "refusal-or-unexpected-completion": "Unexpected completion",
  "refusal": "Refused",
  "empty-completed-response": "Empty response",
  "network-or-invalid-response": "Request failed",
  "transport-error": "Connection failed",
  "refresh-failed": "Token refresh failed",
  "invalid-tool-input": "Invalid tool input",
  "local-validation": "Request rejected",
  "unknown-error": "Unknown API error",
}

export const probeReason = (code: string): string =>
  reasonLabels[code]
  ?? (/^HTTP-\d{3}$/.test(code) ? `HTTP ${code.slice(5)}` : "Unknown result")

// Sized once from every ID the run will probe, so rows printed as each probe finishes line up. The
// width is that of the ID as printed, after controls and secrets are removed, and at least 14. A long
// ID widens the table rather than wrapping, so it stays whole and can be copied.
export const probeColumnWidth = (ids: string[]): number =>
  Math.max(14, ...ids.map((id) => displayWidth(printableCell(id))))

// The six-column TIME field: seconds below 999.95 s (so 999,999 ms is not printed as "1000.0s"),
// minutes below an hour, then hours, whole from 1000 h on, so a long run never widens the column.
const probeTime = (row: ProbeRow): string => {
  if (!row.sent) {
    return "-"
  }

  const seconds = row.latency / 1000
  if (seconds < 999.95) {
    return `${seconds.toFixed(1)}s`
  }

  if (seconds < 3600) {
    return `${(seconds / 60).toFixed(1)}m`
  }

  const hours = `${(seconds / 3600).toFixed(1)}h`
  return hours.length <= timeWidth ? hours : `${Math.round(seconds / 3600)}h`
}

interface ProbeCells {
  row?: ProbeRow
  unicode: boolean
}

// The probe table on the shared renderer, so every cell is cleaned and has its secrets scrubbed before
// it is laid out, and its color wraps the text alone.
const probeColumns: Array<TableColumn<ProbeCells>> = [
  { header: "MODEL", align: "left", cell: (cells) => cells.row?.id ?? "" },
  {
    header: "STATUS",
    align: "left",
    cell: (cells) => cells.row === undefined ? "" : `${mark(marks[cells.row.status], cells.unicode)} ${cells.row.status}`,
    tone: (cells) => cells.row === undefined ? undefined : tones[cells.row.status],
  },
  { header: "TIME", align: "right", cell: (cells) => cells.row === undefined ? "" : probeTime(cells.row) },
  {
    header: "RESULT",
    align: "left",
    cell: (cells) => cells.row === undefined ? "" : probeReason(cells.row.detail) + (cells.row.unverified ? " *" : ""),
  },
]

export const renderProbeHeader = (width: number, color = false): string =>
  renderTable(probeColumns, [], color, [width, statusWidth, timeWidth])[0]

// One row, at the widths the header was printed with.
export const renderProbeRow = (row: ProbeRow, width: number, color: boolean, unicode = unicodeEnabled()): string[] =>
  [renderTable(probeColumns, [{ row, unicode }], color, [width, statusWidth, timeWidth])[1]]

export const renderProbeSummary = (rows: ProbeRow[], color = false, unicode = unicodeEnabled()): string => {
  const label = boldText("Summary:", color)

  if (!rows.length) {
    return `${label} no models to test`
  }

  // The summary lists statuses in this key order and leaves out any with no rows.
  const labels: Record<ProbeStatus, string> = {
    PASS: "passed",
    FAIL: "failed",
    INCOMPLETE: "incomplete",
    SKIPPED: "skipped",
    NOT_TESTED: "not tested",
  }

  return `${label} `
    + (Object.keys(labels) as ProbeStatus[])
      .flatMap((status) => {
        const count = rows.filter((row) => row.status === status).length
        return count ? [`${count} ${labels[status]}`] : []
      })
      .join(unicode ? " · " : " - ")
}

export const renderProbeDetails = (row: ProbeRow, diagnostic?: RequestDiagnostic): string[] => {
  // Diagnostic fields have already crossed the trace's disclosure-safe allowlist.
  const lines = [
    `  effort=${row.effort} max_tokens=${row.maxTokens} planned_route=${row.endpoint}`,
    `  reported=${row.reported} reason=${row.detail}`,
  ]

  if (row.routeSource) {
    lines.push(`  route_source=${row.routeSource} advertised_endpoints=${row.advertisedEndpoints} unknown_endpoints=${row.unknownEndpoints}`)
  }

  lines.push(`  sent=${row.sent ? row.id : "not-started"}`)

  if (!diagnostic) {
    return [...lines, "  request=not started"]
  }

  lines.push(`  request_id=${diagnostic.requestId}`)
  lines.push(`  client_http=${diagnostic.status ?? "unknown"} response=${diagnostic.responseState ?? "unknown"} terminal=${diagnostic.terminal ? "observed" : "not observed"}`)

  for (const exchange of diagnostic.exchanges) {
    lines.push(`  route=${exchange.path} upstream_http=${exchange.status ?? "unknown"} response=${exchange.responseState ?? "unknown"}${exchange.discarded ? " discarded=yes" : ""}`)
    lines.push(`  upstream_request_id=${exchange.upstreamRequestId ?? "unknown"}`)
    if (exchange.providerRequestId) {
      lines.push(`  provider_request_id=${exchange.providerRequestId}`)
    }

    if (exchange.model && exchange.model !== row.reported) {
      lines.push(`  upstream_model=${exchange.model}`)
    }

    if (exchange.messageId) {
      lines.push(`  message_id=${exchange.messageId}`)
    }

    const outcome = exchange.stopReason ?? exchange.finishReason ?? exchange.responseStatus
    if (outcome || exchange.error) {
      lines.push(`  outcome=${outcome ?? "unknown"}${exchange.error ? ` transport=${exchange.error}` : ""}`)
    }

    if (exchange.refusalCategory) {
      lines.push(`  refusal_category=${exchange.refusalCategory}`)
    }

    if (exchange.incompleteReason) {
      lines.push(`  incomplete_reason=${exchange.incompleteReason}`)
    }
  }

  if (diagnostic.refreshes.length) {
    lines.push(`  refresh=${diagnostic.refreshes.join(",")}`)
  }

  lines.push(`  capture=${diagnostic.capture.state}`)
  if (diagnostic.capture.state === "complete") {
    lines.push(`  Offline replay: copilot-relay replay ${diagnostic.requestId}`)
  } else if (diagnostic.capture.state === "off") {
    lines.push("  Replay unavailable: capture is off or was not retained; enable captureFailures or debug for private captures.")
  } else {
    lines.push("  Replay unavailable: capture is not complete.")
  }

  return lines
}

const apiFailureCodes = [
  "invalid-tool-input",
  "malformed-response",
  "upstream-response-failed",
  "unknown-error",
  "network-or-invalid-response",
  "transport-error",
]

// One short next step per failure category, broken into lines of at most 80 columns; the summary
// deduplicates repeated hints.
export const probeHint = (code: string): string | undefined => {
  if (code === "protocol-policy-conflict") {
    return "Protocol policy: review claudeUpstreamApi and the advertised endpoints\nbefore changing an existing conversation's route."
  }

  // Skipped rows were never sent upstream, so they say nothing about account access.
  if (code === "unsupported-relay-endpoint" || code === "no-advertised-endpoint") {
    return "Route unavailable: --details distinguishes missing support from account access;\nskipped models were not sent an inference request."
  }

  if (code === "probe-timeout" || code === "upstream-timeout-or-HTTP-504") {
    return "Timeout: check connection and configured deadline."
  }

  if (code === "authentication-rejected" || code === "refresh-failed") {
    return "Authentication: run copilot-relay auth before another probe."
  }

  if (code === "access-denied") {
    return "Access: check this account's model entitlement and gateway policy."
  }

  if (code === "rate-limited") {
    return "Rate limit: wait before retrying; repeated probes consume usage."
  }

  if (code === "refusal") {
    return "Refusal: inspect the failing request's evidence;\na short probe does not explain its cause."
  }

  if (code.includes("budget-exhausted")) {
    return "Output limit: reachability is not completion; review the probe's output budget."
  }

  if (code === "model-mismatch") {
    return "Model mismatch: compare selected, sent and reported IDs with --details."
  }

  if (code === "model-not-supported") {
    return "Model not supported: upstream lists this ID but rejects inference for it;\nchoose another model."
  }

  if (apiFailureCodes.includes(code) || /^HTTP-5\d\d$/.test(code)) {
    return "API failure: the request ID locates the local summary;\n--details shows evidence on a new probe."
  }

  return undefined
}

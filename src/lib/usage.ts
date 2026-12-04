// The Copilot plan and quota for `copilot-relay usage`, as GitHub's copilot_internal/user reports
// them.
//
// The request is made with the stored GitHub token, so no relay needs to run and no Copilot token
// is exchanged. It goes through upstreamProxy, read from config.yaml without writing it. This
// module writes no file and never logs. GitHub's answer also identifies the account, with fields
// such as the login, organization lists and tracking ids, so only the plan and quota fields are
// kept. Printed text is checked for the stored token: a failure line has it redacted or loses its
// reason, and an answer that would show it is refused. showsToken says how far the check reaches.
import { readExistingAppConfig } from "~/lib/app-config"
import { getCopilotUsage, readStoredGitHubToken } from "~/lib/auth"
import { vscodeVersion } from "~/lib/config"
import { HTTPError } from "~/lib/error"
import { withoutLogging } from "~/lib/log"
import { homeRelative, paths } from "~/lib/paths"
import { colorText, columnWidths, heading, mark, printableCell, renderTable, terminalText, unicodeEnabled, type TableColumn, type TerminalTone } from "~/lib/terminal"
import { configureUpstreamDispatcher, InvalidProxyEnvironmentError } from "~/lib/upstream-dispatcher"

// The quota ids GitHub sends today. They are always listed first, in this order; any other id the
// response carries follows them.
const knownQuotaIds = ["chat", "completions", "premium_interactions"] as const

/** One quota as GitHub reports it. A field that is absent, or not of the type GitHub sends, is null. */
export interface QuotaSnapshot {
  unlimited: boolean | null
  entitlement: number | null
  remaining: number | null
  percent_remaining: number | null
  overage_permitted: boolean | null
  overage_count: number | null
  token_based_billing: boolean | null
  credits_used: number | null
}

/**
 * The plan and quota fields of GitHub's answer, under GitHub's own names, and nothing else.
 *
 * Every key is always present, null when GitHub did not report it, so `--json` prints the same keys
 * for every account. Strings are terminal-safe.
 */
export interface CopilotUsage {
  copilot_plan: string | null
  access_type_sku: string | null
  quota_reset_date: string | null
  /** Every known quota id, null when not reported, and any other id the answer carries. */
  quota_snapshots: Record<string, QuotaSnapshot | null>
}

/** A failure the command reports. The message is one printable line and never holds the token. */
export class CopilotUsageError extends Error {}

const notAnObject = "GitHub's answer to the usage request was not a JSON object."

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// GitHub's value when it has the type GitHub sends. Anything else counts as not reported rather
// than being converted into a guess.
const stringField = (value: unknown): string | null =>
  typeof value === "string" ? terminalText(value) : null

const numberField = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const booleanField = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null

const parseSnapshot = (value: unknown): QuotaSnapshot | null => {
  if (!isRecord(value)) {
    return null
  }

  return {
    unlimited: booleanField(value.unlimited),
    entitlement: numberField(value.entitlement),
    remaining: numberField(value.remaining),
    percent_remaining: numberField(value.percent_remaining),
    overage_permitted: booleanField(value.overage_permitted),
    overage_count: numberField(value.overage_count),
    token_based_billing: booleanField(value.token_based_billing),
    credits_used: numberField(value.credits_used),
  }
}

/**
 * The plan and quota fields of a copilot_internal/user answer, each checked on its own.
 *
 * Throws CopilotUsageError when the answer is not a JSON object at all.
 */
export const parseCopilotUsage = (body: unknown): CopilotUsage => {
  if (!isRecord(body)) {
    throw new CopilotUsageError(notAnObject)
  }

  const quota = body.quota_snapshots
  const reported: Record<string, unknown> = isRecord(quota) ? quota : {}
  const snapshots = new Map<string, QuotaSnapshot | null>()

  for (const id of knownQuotaIds) {
    snapshots.set(id, parseSnapshot(reported[id]))
  }

  for (const [rawId, value] of Object.entries(reported)) {
    const id = terminalText(rawId)

    // An id that is blank once made terminal-safe, or that then reads as one already listed, would
    // print as a row that cannot be told apart from another.
    if (id === "" || snapshots.has(id)) {
      continue
    }

    snapshots.set(id, parseSnapshot(value))
  }

  return {
    copilot_plan: stringField(body.copilot_plan),
    access_type_sku: stringField(body.access_type_sku),
    quota_reset_date: stringField(body.quota_reset_date),
    quota_snapshots: Object.fromEntries(snapshots),
  }
}

const notReported = "not reported"

// GitHub's number with thousands separators and every decimal it sent; nothing rounded or derived.
const formatNumber = (value: number | null): string => {
  if (value === null) {
    return "?"
  }

  const text = String(value)
  // An exponent form such as 1e-7 is printed as is: grouping its digits would round it.
  if (text.includes("e")) {
    return text
  }

  const [whole, fraction] = text.split(".")
  const grouped = Number(whole).toLocaleString("en-US")

  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

// GitHub's own percent_remaining decides how low a quota is.
const lowState = (snapshot: QuotaSnapshot): "warn" | "fail" | undefined => {
  if (snapshot.unlimited === true || snapshot.percent_remaining === null) {
    return undefined
  }

  if (snapshot.percent_remaining < 5) {
    return "fail"
  }

  return snapshot.percent_remaining < 20 ? "warn" : undefined
}

const lowTones: Record<"warn" | "fail", TerminalTone> = { warn: "warning", fail: "bad" }

const formatLeft = (snapshot: QuotaSnapshot, unicode: boolean): string => {
  if (snapshot.unlimited === true) {
    return "unlimited"
  }

  const left = `${formatNumber(snapshot.remaining)} of ${formatNumber(snapshot.entitlement)}`
  const state = lowState(snapshot)

  return state === undefined ? left : `${mark(state, unicode)} ${left}`
}

const formatPermitted = (snapshot: QuotaSnapshot): string => {
  if (snapshot.overage_permitted === true) {
    return "permitted"
  }

  return snapshot.overage_permitted === false ? "not permitted" : "?"
}

// The overage count GitHub reports, or nothing when it reports none.
const formatOverageUsed = (snapshot: QuotaSnapshot): string =>
  snapshot.overage_count === null || snapshot.overage_count === 0 ? "" : `${formatNumber(snapshot.overage_count)} overage used`

interface QuotaRow {
  id: string
  snapshot: QuotaSnapshot | null
}

// A quota's details below its row, one per line: GitHub's percent left for a limited quota, then the
// overage used and the credits used when GitHub reports them. They sit outside the table's columns,
// so a long number never widens the table.
const quotaDetails = (snapshot: QuotaSnapshot | null): Array<string> => {
  if (snapshot === null) {
    return []
  }

  const details: Array<string> = []
  if (snapshot.unlimited !== true) {
    details.push(`${formatNumber(snapshot.percent_remaining)}% left`)
  }

  const used = formatOverageUsed(snapshot)
  if (used !== "") {
    details.push(used)
  }

  if (snapshot.credits_used !== null && snapshot.credits_used !== undefined) {
    details.push(`${formatNumber(snapshot.credits_used)} credits used`)
  }

  return details
}

/** The report as text lines. Kept free of IO, so it is tested without a terminal. */
export const renderCopilotUsage = (usage: CopilotUsage, color = false, unicode = unicodeEnabled()): Array<string> => {
  const shown = (value: string | null): string => value ?? colorText(notReported, "muted", color)

  // The known ids first, in their fixed order, whatever order the object holds its keys in.
  const known: Array<string> = [...knownQuotaIds]
  const ids = [...known, ...Object.keys(usage.quota_snapshots).filter((id) => !known.includes(id))]
  const rows: Array<QuotaRow> = ids.map((id) => ({ id, snapshot: usage.quota_snapshots[id] ?? null }))

  const columns: Array<TableColumn<QuotaRow>> = [
    { header: "QUOTA", align: "left", cell: (row) => row.id },
    {
      header: "LEFT",
      align: "left",
      cell: (row) => row.snapshot === null ? notReported : formatLeft(row.snapshot, unicode),
      tone: (row) => {
        if (row.snapshot === null) {
          return "muted"
        }

        const state = lowState(row.snapshot)
        return state === undefined ? undefined : lowTones[state]
      },
    },
    { header: "OVERAGE", align: "left", cell: (row) => row.snapshot === null ? "" : formatPermitted(row.snapshot) },
  ]

  // The table without details, then each quota's details under its row, indented to the LEFT column.
  const [header, ...body] = renderTable(columns, rows, color)
  const detailIndent = " ".repeat(2 + columnWidths(columns, rows)[0] + 2)
  const detailLines = (row: QuotaRow): Array<string> => quotaDetails(row.snapshot).map((detail) => `${detailIndent}${printableCell(detail)}`)
  const table = [header, ...body.flatMap((line, index) => [line, ...detailLines(rows[index])])]

  const separator = unicode ? " · " : " - "
  const lines = [heading("Copilot plan", `${shown(usage.copilot_plan)}${separator}resets ${shown(usage.quota_reset_date)}`, color, unicode)]
  if (usage.access_type_sku !== null) {
    lines.push(`SKU ${usage.access_type_sku}`)
  }

  return [...lines, "", ...table]
}

// A stalled connection fails with a clear line instead of waiting for the socket timeouts.
const requestTimeoutSeconds = 30

const tokenInAnswer = "GitHub's answer to the usage request contains the stored token, so none of it is printed."

// The token as a terminal shows it. Text is searched only after terminalText has run, because
// removing a hidden character can join a split token back up. A token with no visible character
// cannot show in printed text, and every text would contain its empty visible form.
const visibleToken = (token: string): string => terminalText(token)

// fetch can quote a header value in its error, so a failure line loses the token before it is
// shown.
const withoutToken = (line: string, token: string): string => {
  const visible = visibleToken(token)

  return visible === "" ? line : line.replaceAll(visible, "[redacted]")
}

// The ASCII letters and digits of a text, in order. Any other character, a space or a letter of
// another script included, counts as a separator, so inserting one cannot hide the token.
const lettersAndDigits = (text: string): string => text.replace(/[^A-Za-z0-9]/g, "")

// A token is matched by its letters and digits alone only when it has at least this many: a
// shorter run could occur in ordinary text by chance. A GitHub token has far more.
const minimumSpelledLength = 16

// True when the text holds the token's letters and digits in order, with only other characters
// between them.
const spellsToken = (text: string, token: string): boolean => {
  const spelled = lettersAndDigits(visibleToken(token))

  return spelled.length >= minimumSpelledLength && lettersAndDigits(text).includes(spelled)
}

// True when the report or --json would show the token. terminalText makes the answer's strings
// safe but does not redact them, and GitHub, or a proxy in the way, can echo credentials back.
//
// The check is bounded. It finds the token written exactly, written with other characters between
// its letters and digits, or spread over the plan, SKU, reset date and quota ids, which are joined
// in the order --json prints them. A token written any other way, such as in another case or
// encoding, is not found. The answer's numbers and booleans are not searched; they print in the
// command's own format.
const showsToken = (usage: CopilotUsage, token: string): boolean => {
  const visible = visibleToken(token)
  const printed = [
    usage.copilot_plan,
    usage.access_type_sku,
    usage.quota_reset_date,
    ...Object.keys(usage.quota_snapshots),
  ].filter((text) => text !== null)

  if (visible !== "" && printed.some((text) => text.includes(visible))) {
    return true
  }

  return spellsToken(printed.join(""), token)
}

// The most specific reason a request failed. fetch rejects with a bare "fetch failed" and keeps the
// reason in `cause`; a refused connection's cause can be an AggregateError with an empty message
// and only a code.
const failureReason = (error: unknown): string => {
  const cause = error instanceof Error ? error.cause : undefined

  if (cause instanceof Error && cause.message !== "") {
    return cause.message
  }

  const code = (cause as NodeJS.ErrnoException | undefined)?.code

  if (typeof code === "string") {
    return code
  }

  return error instanceof Error && error.message !== "" ? error.message : String(error)
}

// AbortSignal.timeout aborts the request, or the read of its body, with a DOMException named
// TimeoutError.
const isTimeout = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "name" in error && error.name === "TimeoutError"

// One line for each way the request can fail. It never holds the token or the request headers.
const describeRequestFailure = async (error: unknown, token: string): Promise<CopilotUsageError> => {
  if (error instanceof HTTPError) {
    // An unread body can hold its connection open; release it before exiting.
    await error.response.body?.cancel().catch(() => {})

    const status = error.response.status

    if (status === 401 || status === 403) {
      return new CopilotUsageError(
        `GitHub rejected the stored token (HTTP ${status}). Sign in again with copilot-relay auth.`,
      )
    }

    return new CopilotUsageError(`GitHub answered the usage request with HTTP ${status}.`)
  }

  if (isTimeout(error)) {
    return new CopilotUsageError(`GitHub did not answer within ${requestTimeoutSeconds} seconds.`)
  }

  // response.json() could not parse the body.
  if (error instanceof SyntaxError) {
    return new CopilotUsageError(notAnObject)
  }

  const line = withoutToken(terminalText(`Could not reach GitHub: ${failureReason(error)}`), token)

  // A reason that still spells the token, with a separator inside it, cannot be cut out the way an
  // exact copy is, so the reason is left out.
  return new CopilotUsageError(spellsToken(line, token) ? "Could not reach GitHub." : line)
}

// A read failure is reported by its error code, such as EACCES. The message of a file error only
// repeats the path, and any other error could carry anything.
const readToken = async (): Promise<string> => {
  let token: string | undefined

  try {
    token = await readStoredGitHubToken()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    const reason = typeof code === "string" ? `: ${code}` : ""

    throw new CopilotUsageError(terminalText(`Could not read the GitHub token at ${homeRelative(paths.githubTokenPath)}${reason}.`))
  }

  if (token === undefined) {
    throw new CopilotUsageError(
      // One line within 80 columns: the path from ~ and the command to run.
      terminalText(`No GitHub token at ${homeRelative(paths.githubTokenPath)}. Run copilot-relay auth.`),
    )
  }

  return token
}

/**
 * Builds this process's upstream dispatcher from upstreamProxy, as start, auth and models do, but
 * reads config.yaml without creating, completing or rewriting it. Without a config.yaml the
 * request connects directly.
 *
 * A config.yaml that cannot be read or is invalid gets one fixed line, whatever the reason, so no
 * text from that file can reach the terminal: it can hold credentials, such as an upstreamProxy
 * password.
 */
const applyUpstreamProxy = async (): Promise<void> => {
  let upstreamProxy: string | undefined

  try {
    upstreamProxy = (await readExistingAppConfig())?.upstreamProxy
  } catch {
    throw new CopilotUsageError(
      terminalText(`Could not read the config at ${paths.configPath}; fix it, then run copilot-relay usage again.`),
    )
  }

  try {
    configureUpstreamDispatcher(upstreamProxy)
  } catch (error) {
    if (error instanceof InvalidProxyEnvironmentError) {
      throw new CopilotUsageError(error.message)
    }

    throw error
  }
}

// The request behind loadCopilotUsage.
const requestCopilotUsage = async (): Promise<CopilotUsage> => {
  const token = await readToken()
  await applyUpstreamProxy()
  let body: unknown

  try {
    // The editor version every GitHub call sends, taken from the constant rather than through
    // readProxyConfig(readAppConfig()): readAppConfig creates or completes config.yaml, and this
    // command writes nothing.
    body = await getCopilotUsage(token, vscodeVersion, AbortSignal.timeout(requestTimeoutSeconds * 1000))
  } catch (error) {
    throw await describeRequestFailure(error, token)
  }

  const usage = parseCopilotUsage(body)

  // Refused rather than redacted: an answer that echoes the credentials back is not one to trust,
  // and a redacted plan or quota id would print as if it were data.
  if (showsToken(usage, token)) {
    throw new CopilotUsageError(tokenInAnswer)
  }

  return usage
}

/**
 * The Copilot plan and quota of the stored GitHub token's account.
 *
 * Reads the token file and config.yaml, and asks GitHub through upstreamProxy; writes nothing.
 * Logging is off throughout, so a line the upstream request would log, such as the hint about an
 * ignored proxy variable, never reaches the log file. Every failure becomes a CopilotUsageError
 * whose message is the line to print.
 */
export const loadCopilotUsage = (): Promise<CopilotUsage> => withoutLogging(requestCopilotUsage)

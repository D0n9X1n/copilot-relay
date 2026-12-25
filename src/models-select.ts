import { defineCommand } from "citty"

import { loadStandaloneModelCatalog, type CopilotModelCatalog } from "~/copilot/models"
import { getRelayBaseUrl } from "~/lib/address"
import { readSelectionDocument, ConfigValidationError, writeModelSelection } from "~/lib/app-config"
import { FileConflictError, sameFileSnapshot } from "~/lib/atomic-file"
import { setupProxyAuth, signInLines } from "~/lib/auth"
import { applyClientSetup, planClientSetup, setupTargets, type ClientSetupPlan, type SetupTarget } from "~/lib/client-setup"
import { ClientPicksError, readClientPicks, recordClientVerification, saveClientPicks } from "~/lib/client-status"
import { readProxyConfig, type ProxyConfig } from "~/lib/config"
import { PrivateStorePermissionsError } from "~/lib/first-original"
import { flushLogs, registerLogSecret, setLogLevel, withoutConsoleLogging } from "~/lib/log"
import { choiceLine, ModelPicker } from "~/lib/model-picker"
import { canonicalModelId } from "~/lib/models"
import { homeRelative } from "~/lib/paths"
import { registerSensitiveOrigin } from "~/lib/redact"
import { verifiedFiles } from "~/lib/setup-files"
import { recordSetupSelection } from "~/lib/setup-receipt"
import { boldText, colorEnabled, colorText, cutCell, displayWidth, italicText, printableCell, unicodeEnabled, withKeyboard, wrapCells, wrapText } from "~/lib/terminal"
import { configureUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { listedModels } from "./models"
import { renderSetupReport } from "./setup"

interface SelectionOptions {
  targets: readonly SetupTarget[]
  ids?: readonly string[]
  apply?: boolean
  setup?: boolean
  yes?: boolean
  force?: boolean
  details?: boolean
  namedTargets?: boolean
}

class SelectionError extends Error {}

interface ReviewLine {
  text: string
  style?: "heading" | "good" | "warning"
}

const styleReviewLine = ({ text, style }: ReviewLine, color: boolean): string => {
  if (style === "heading") {
    return boldText(text, color)
  }

  return style === undefined ? text : colorText(text, style, color)
}

const changeSummary = (previous: readonly string[], models: readonly string[]): ReviewLine[] => {
  const added = models.filter((id) => !previous.includes(id))
  const removed = previous.filter((id) => !models.includes(id))
  const retained = previous.filter((id) => models.includes(id))
  const retainedOrder = models.filter((id) => previous.includes(id))
  const reordered = retained.some((id, i) => retainedOrder[i] !== id)
  return [
    { text: "Review model selection", style: "heading" },
    { text: printableCell(`Default: ${models[0]}`), style: "good" },
    { text: printableCell(`Order: ${models.join(", ")}`) },
    { text: printableCell(`Added: ${added.join(", ") || "none"}`), style: added.length ? "good" : undefined },
    { text: printableCell(`Removed: ${removed.join(", ") || "none"}`), style: removed.length ? "warning" : undefined },
    { text: `Reordered: ${reordered ? "yes" : "no"}` },
  ]
}

const destinations = (plan: ClientSetupPlan): string[] =>
  plan.rows.flatMap((row) => [
    `  ${row.target}: ${row.status}  ${homeRelative(row.path)}`.trimEnd(),
    ...(row.summary ? [`    ${row.summary}`] : []),
  ]).map(printableCell)

const resizeNotice = (width: number, height: number, color: boolean): string[] => {
  const cut = (text: string) => cutCell(text, width, unicodeEnabled() ? "…" : ">")
  return [
    colorText(cut("Enlarge the terminal"), "warning", color),
    italicText(cut("Press a key to redraw."), color), italicText(cut("Ctrl-C: cancel"), color),
  ].slice(0, Math.max(1, height - 1))
}

const targetChoices = (available: readonly SetupTarget[], selected: readonly SetupTarget[], position: number, width: number, color: boolean): string[] => {
  const marker = unicodeEnabled() ? "…" : ">"
  const cut = (text: string) => cutCell(text, width, marker)
  const rows = available.map((id, i) => {
    const checked = selected.includes(id)
    return choiceLine(`${checked ? "[x]" : "[ ]"} ${id}`, i === position, checked, width, marker, color)
  })
  return [
    boldText(cut("Choose clients"), color), italicText(cut("Space: toggle; Enter: review"), color), ...rows,
    boldText(cut(`${position === rows.length ? ">" : " "} Done`), color), italicText(cut("Ctrl-C: cancel"), color),
  ]
}

// Reserve the last physical row for the final newline. The summary and consent never scroll;
// destinations and any shortened summary lines are available in full on the numbered pages.
const reviewPage = (summary: ReviewLine[], plan: ClientSetupPlan, requested: number, position: number, width: number, height: number, color: boolean) => {
  const cut = (line: string) => cutCell(line, width, unicodeEnabled() ? "…" : ">")
  const actions = ["Save only", "Save and apply", "Back", "Choose clients"].map((label, index) => `${index === position ? ">" : " "} ${label}`)
  // Pack whole actions in a short terminal. Never break the label away from its cursor.
  const actionRows: string[] = []
  for (const action of actions) {
    const previous = actionRows.at(-1)
    if (height < 18 && previous && displayWidth(`${previous} ${action}`) <= width) {
      actionRows[actionRows.length - 1] = `${previous} ${action}`
    } else {
      actionRows.push(action)
    }
  }

  const footer = [
    ...actionRows.map((line) => boldText(cut(line), color)),
    italicText(cut("Up/Down: move  Enter: confirm"), color), italicText(cut("Ctrl-C: cancel"), color),
  ]
  const overflow = summary.filter((line) => displayWidth(line.text) > width).map((line) => line.text)
  const all = [...destinations(plan), ...overflow].flatMap((line) => wrapCells(line, width))
  const pinned = summary.map((line) => styleReviewLine({ ...line, text: cut(line.text) }, color))
  const pageSize = height - pinned.length - footer.length - 2
  if (pageSize < 1 || width < 24) {
    // Never accept Enter on a screen too small to display what would be authorized. The next
    // key after resizing redraws rather than approving the previously invisible action.
    return { lines: resizeNotice(width, height, color), page: 0, canConfirm: false }
  }

  const pages = Math.max(1, Math.ceil(all.length / pageSize))
  const page = Math.max(0, Math.min(requested, pages - 1))
  const hint = cut(`Clients/details ${page + 1}/${pages} (PgUp/PgDn)`)
  const body = all.slice(page * pageSize, (page + 1) * pageSize)
  const padding = Array<string>(pageSize - body.length).fill("")
  const lines = [...pinned, italicText(hint, color), ...body, ...padding, ...footer]
  return { lines, page, canConfirm: true }
}

/** Signs in, with a device code when allowed, and reads the model catalog. Both stay off the console. */
export const readSignedInCatalog = (config: ProxyConfig, allowDeviceLogin: boolean): Promise<CopilotModelCatalog> =>
  withoutConsoleLogging(async () => {
    const lookup = new AbortController()
    try {
      await setupProxyAuth(config, {
        allowDeviceLogin,
        loginSignal: lookup.signal,
        onDeviceCode: (url, code) => console.error(signInLines(url, code).map(printableCell).join("\n")),
      }).catch(() => {
        throw new SelectionError("Could not authenticate. Run copilot-relay auth interactively, then retry.")
      })
      return await loadStandaloneModelCatalog(config).catch(() => {
        throw new SelectionError("Could not read the upstream model catalog. No settings changed.")
      })
    } finally {
      lookup.abort()
    }
  })

const run = async (options: SelectionOptions): Promise<void> => {
  const color = colorEnabled()
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.yes)
  const document = await readSelectionDocument().catch((error: unknown) => {
    // Parser diagnostics omit values; filesystem errors may disclose private paths.
    if (error instanceof ConfigValidationError) {
      throw new SelectionError(error.message)
    }

    throw new SelectionError("Could not read config.yaml. Check the configuration before selecting models.")
  })
  if (!interactive && !options.setup && !options.ids?.length) {
    throw new SelectionError("Without a terminal, pass ordered IDs: copilot-relay models select <id> [id...].")
  }

  if (options.setup && !interactive && !options.yes && !options.namedTargets) {
    throw new SelectionError("Name the setup targets or pass --yes to apply the configured selection.")
  }

  const appConfig = document.config
  registerLogSecret(appConfig.apiKey)
  registerSensitiveOrigin(appConfig.copilotBaseUrl)
  setLogLevel(appConfig.logLevel)
  configureUpstreamDispatcher(appConfig.upstreamProxy)
  const config = readProxyConfig(appConfig)
  const catalog = await readSignedInCatalog(config, interactive)
  // Only exact, safe catalog identities can be persisted. In particular a display ID scrubbed to
  // another model's spelling must not be used as evidence that the raw ID was advertised.
  const safeCatalog = { ...catalog, models: new Map([...catalog.models].filter(([id]) =>
    /^[a-z\d][a-z\d._-]{0,127}$/i.test(id) && printableCell(id) === id && !/(?:gh[pousr]_|github_pat_|sk-|eyJ)/.test(id))) }
  const rows = listedModels(config, safeCatalog, appConfig).filter((row) => !row.unusable)
  const eligible = new Set(rows.map((row) => row.id))
  const previous = appConfig.models.map((id) => canonicalModelId(id, catalog.models))
  const validate = (ids: readonly string[]): string[] => {
    if (!ids.length || ids.some((id) => !eligible.has(id))) {
      throw new SelectionError("Choose exact, available chat model IDs from copilot-relay models.")
    }

    if (new Set(ids.map((id) => id.toLowerCase())).size !== ids.length) {
      throw new SelectionError("Duplicate model IDs are not allowed.")
    }

    return [...ids]
  }

  if (!rows.length) {
    throw new SelectionError("The upstream catalog has no selectable models. No settings changed.")
  }

  const baseUrl = getRelayBaseUrl(appConfig.host, appConfig.port)
  const prepare = async (ids: readonly string[], targets: readonly SetupTarget[]) => {
    const models = validate(ids)
    const plan = await planClientSetup(targets, { appConfig: { ...appConfig, models }, baseUrl, catalog, force: Boolean(options.force), namedTargets: options.namedTargets })
    return { models, plan }
  }

  const initial = options.ids?.length ? validate(options.ids) : previous
  const picks = interactive || options.setup || options.apply ? await readClientPicks() : undefined
  let consent: { models: string[]; plan: ClientSetupPlan; apply: boolean } | undefined
  if (interactive) {
    const picker = new ModelPicker(rows, initial)
    const defaultAction = Number(Boolean(options.setup || options.apply))
    consent = await withKeyboard(async (next) => {
      // A named client setup reviews the saved list. Untargeted or fresh setup starts at the
      // picker, even when auth has already materialized the defaults.
      let models = options.namedTargets && document.snapshot.raw !== null && initial.every((id) => eligible.has(id)) ? initial : undefined
      let targets = options.namedTargets ? [...options.targets] : [...(picks?.targets ?? options.targets)]
      while (true) {
        while (!models) {
          const width = process.stdout.columns || 80
          const height = process.stdout.rows || 24
          const lines = picker.lines(width, height, unicodeEnabled(), color)
          const fits = width >= 24 && lines.length < height
          draw(fits ? lines : resizeNotice(width, height, color))
          const key = await next()
          if (!key) {
            return
          }

          if (fits) {
            models = picker.key(key.name ?? "", key.sequence)
          }
        }

        let editingTargets = false
        let position = defaultAction
        let page = 0
        const summary = changeSummary(previous, models)
        let prepared = await prepare(models, targets)
        while (true) {
          const width = process.stdout.columns || 80
          const height = process.stdout.rows || 24
          let canConfirm = true
          const choices = editingTargets ? options.targets.length + 1 : 4
          if (editingTargets) {
            const lines = targetChoices(options.targets, targets, position, width, color)
            canConfirm = width >= 24 && lines.length < height
            draw(canConfirm ? lines : resizeNotice(width, height, color))
          } else {
            const view = reviewPage(summary, prepared.plan, page, position, width, height, color)
            page = view.page
            canConfirm = view.canConfirm
            draw(view.lines)
          }

          const key = await next()
          if (!key) {
            return
          }

          if (!canConfirm) {
            continue
          }

          if (key.name === "up" || key.name === "down") {
            position = Math.max(0, Math.min(choices - 1, position + (key.name === "up" ? -1 : 1)))
          } else if (!editingTargets && (key.name === "pagedown" || key.name === "pageup")) {
            page += key.name === "pagedown" ? 1 : -1
          } else if (editingTargets && key.name === "space" && position < options.targets.length) {
            const target = options.targets[position]
            targets = targets.includes(target) ? targets.filter((id) => id !== target) : [...targets, target]
          } else if (key.name === "return") {
            if (editingTargets) {
              editingTargets = false
              position = defaultAction
              page = 0
              prepared = await prepare(models, targets)
            } else if (position === 3) {
              editingTargets = true
              position = 0
            } else if (position === 2) {
              picker.back()
              models = undefined
              break
            } else {
              return { ...prepared, apply: position === 1 }
            }
          }
        }
      }
    })
  } else {
    const prepared = await prepare(initial, options.targets)
    const apply = Boolean(options.setup || options.apply)
    const width = process.stdout.columns || 80
    const summary = changeSummary(previous, prepared.models).flatMap((line) =>
      wrapText(line.text, width).map((text) => styleReviewLine({ ...line, text }, color)))
    if (!apply) {
      summary.push(boldText("If applied to clients:", color), ...destinations(prepared.plan).flatMap((line) => wrapCells(line, width)))
    }

    console.log(summary.join("\n"))
    consent = { ...prepared, apply }
  }

  if (!consent) {
    console.log("Cancelled. No settings changed.")
    return
  }

  // Reject a stale client review before publishing models; saveClientPicks checks again before apply.
  if (consent.apply) {
    const current = await readClientPicks().catch(() => undefined)
    if (!current || !picks || !sameFileSnapshot(picks.snapshot, current.snapshot)) {
      throw new FileConflictError()
    }
  }

  const original = await writeModelSelection(document, consent.models)
  if (original) {
    console.log(`Original relay config:\n${printableCell(original)}\nTo restore, stop the relay and copy this file back to config.yaml.`)
  }

  const width = process.stdout.columns || 80
  console.log(wrapText("Model selection saved. A running relay picks it up for new requests.", width).join("\n"))
  if (!consent.apply) {
    const command = "copilot-relay setup"
    const next = `Client settings unchanged. Run ${command} to apply later.`
    const lines = displayWidth(next) <= width ? [next] : ["Client settings unchanged.", `Run ${command} to apply later.`].flatMap((line) => wrapText(line, width))
    console.log(lines.map((line) => line.replace(command, boldText(command, color))).join("\n"))
    return
  }

  await saveClientPicks(picks!, options.targets, consent.plan.rows.map((row) => row.target))
  const outcomes = await applyClientSetup(consent.plan)
  console.log(renderSetupReport(outcomes, printableCell(baseUrl), { color, width, details: options.details }).join("\n"))
  const appliedConfig = { ...appConfig, models: consent.models }
  for (const outcome of outcomes) {
    await recordClientVerification(outcome.target, appliedConfig, outcome, verifiedFiles(outcome)).catch(() => {
      console.error(`Could not record the ${outcome.target} setup result. Inspect the settings before retrying.`)
      process.exitCode = 2
    })
    if (outcome.status === "applied" || outcome.status === "unchanged") {
      await recordSetupSelection(outcome.target, consent.models).catch(() => {
        console.error(`Verified ${outcome.target}, but could not record its setup status.`)
        process.exitCode = 2
      })
    }
  }

  if (outcomes.some((row) => row.status === "failed")) {
    process.exitCode = 2
  }
}

const draw = (lines: string[]): void => {
  process.stdout.write(`\u001b[H\u001b[J${lines.join("\n")}\n`)
}

export const runSelection = async (options: SelectionOptions): Promise<void> => {
  try {
    await run(options)
  } catch (error) {
    const safe = error instanceof FileConflictError || error instanceof ClientPicksError || error instanceof PrivateStorePermissionsError || error instanceof SelectionError
    console.error(safe ? printableCell(error.message) : "Could not complete the selection. Check settings files and retry.")
    process.exitCode = 1
  } finally {
    await flushLogs()
  }
}

export const modelsSelect = defineCommand({
  meta: { name: "copilot-relay models select", description: "Choose models in order. The first is the default." },
  args: {
    ids: { type: "positional", required: false, description: "Exact model IDs, default first. Required without a terminal." },
    apply: { type: "boolean", description: "Apply to supported clients as well as saving the relay selection." },
    details: { type: "boolean", description: "Show file paths and technical reasons after applying client setup." },
  },
  async run({ rawArgs }) {
    if (rawArgs.some((arg) => arg.startsWith("-") && !["--apply", "--details"].includes(arg))) {
      console.error("Unknown selection option. See copilot-relay models select --help.")
      process.exitCode = 1
      return
    }

    await runSelection({ ids: rawArgs.filter((arg) => !arg.startsWith("-")), apply: rawArgs.includes("--apply"), details: rawArgs.includes("--details"), targets: setupTargets })
  },
})

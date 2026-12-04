import { defineCommand } from "citty"

import { loadStandaloneModelCatalog } from "~/copilot/models"
import { getRelayBaseUrl } from "~/lib/address"
import { readSelectionDocument, RemovedConfigKeysError, writeModelSelection } from "~/lib/app-config"
import { FileConflictError } from "~/lib/atomic-file"
import { setupProxyAuth, signInLines } from "~/lib/auth"
import { applyClientSetup, planClientSetup, setupTargets, type ClientSetupPlan, type SetupTarget } from "~/lib/client-setup"
import { readProxyConfig } from "~/lib/config"
import { flushLogs, registerLogSecret, setLogLevel, withoutConsoleLogging } from "~/lib/log"
import { ModelPicker } from "~/lib/model-picker"
import { canonicalModelId } from "~/lib/models"
import { homeRelative } from "~/lib/paths"
import { registerSensitiveOrigin } from "~/lib/redact"
import { recordSetupSelection } from "~/lib/setup-receipt"
import { colorEnabled, cutCell, displayWidth, printableCell, unicodeEnabled, withKeyboard, wrapCells } from "~/lib/terminal"
import { configureUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { listedModels } from "./models"
import { renderSetupNotes, renderSetupOutcomes } from "./setup"

interface SelectionOptions {
  targets: readonly SetupTarget[]
  ids?: readonly string[]
  apply?: boolean
  setup?: boolean
  yes?: boolean
  force?: boolean
  namedTargets?: boolean
}

class SelectionError extends Error {}

const changeSummary = (previous: readonly string[], models: readonly string[]): string[] => {
  const added = models.filter((id) => !previous.includes(id))
  const removed = previous.filter((id) => !models.includes(id))
  const retained = previous.filter((id) => models.includes(id))
  const retainedOrder = models.filter((id) => previous.includes(id))
  const reordered = retained.some((id, i) => retainedOrder[i] !== id)
  return [
    "Review model selection", `Default: ${models[0]}`, `Order: ${models.join(", ")}`,
    `Added: ${added.join(", ") || "none"}`, `Removed: ${removed.join(", ") || "none"}`,
    `Reordered: ${reordered ? "yes" : "no"}`,
  ].map(printableCell)
}

const destinations = (plan: ClientSetupPlan, instructions: boolean): string[] =>
  plan.rows.flatMap((row) => [
    `  ${row.target}: ${row.status}  ${homeRelative(row.path)}`.trimEnd(),
    ...(instructions && row.detail ? [`    ${row.detail}`] : []),
  ]).map(printableCell)

// Reserve the last physical row for the final newline. The summary and consent never scroll;
// destinations and any shortened summary lines are available in full on the numbered pages.
const reviewPage = (summary: string[], plan: ClientSetupPlan, requested: number, position: number, width: number, height: number) => {
  const cut = (line: string) => cutCell(line, width, unicodeEnabled() ? "…" : ">")
  const actions = ["Save only", "Save and apply", "Back", "Choose clients"].map((label, index) => `${index === position ? ">" : " "} ${label}`)
  const footer = [...actions, "Up/Down: move  Enter: confirm", "Ctrl-C: cancel"]
  // In a short terminal combine the actions into fewer rows before allocating detail space.
  if (height < 18) {
    footer.splice(0, actions.length, ...wrapCells(actions.join(" "), width))
  }

  const overflow = summary.filter((line) => displayWidth(line) > width)
  const all = [...destinations(plan, false), ...overflow].flatMap((line) => wrapCells(line, width))
  const pinned = summary.map(cut)
  const pageSize = height - pinned.length - footer.length - 2
  if (pageSize < 1 || width < 24) {
    // Never accept Enter on a screen too small to display what would be authorized. The next
    // key after resizing redraws rather than approving the previously invisible action.
    const notice = ["Enlarge the terminal", "Press a key to redraw.", "Ctrl-C: cancel"]
    return { lines: notice.slice(0, Math.max(1, height - 1)).map(cut), page: 0, canConfirm: false }
  }

  const pages = Math.max(1, Math.ceil(all.length / pageSize))
  const page = Math.max(0, Math.min(requested, pages - 1))
  const hint = cut(`Clients/details ${page + 1}/${pages} (PgUp/PgDn)`)
  const body = all.slice(page * pageSize, (page + 1) * pageSize)
  const padding = Array<string>(pageSize - body.length).fill("")
  const lines = [...pinned, hint, ...body, ...padding, ...footer.map(cut)]
  return { lines, page, canConfirm: true }
}

const run = async (options: SelectionOptions): Promise<void> => {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !options.yes)
  const document = await readSelectionDocument().catch((error: unknown) => {
    // The parser reports removed keys and line numbers without their values. Do not lose that
    // recovery guidance or expose filesystem errors from below the parser.
    if (error instanceof RemovedConfigKeysError) {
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
  const catalog = await withoutConsoleLogging(async () => {
    const lookup = new AbortController()
    try {
      await setupProxyAuth(config, {
        allowDeviceLogin: interactive,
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
    const plan = await planClientSetup(targets, { appConfig: { ...appConfig, models }, baseUrl, catalog, force: Boolean(options.force) })
    return { models, plan }
  }

  const initial = options.ids?.length ? validate(options.ids) : previous
  let consent: { models: string[]; plan: ClientSetupPlan; apply: boolean } | undefined
  if (interactive) {
    const picker = new ModelPicker(rows, initial)
    const defaultAction = Number(Boolean(options.setup || options.apply))
    consent = await withKeyboard(async (next) => {
      // A named client setup reviews the saved list. Untargeted or fresh setup starts at the
      // picker, even when auth has already materialized the defaults.
      let models = options.namedTargets && document.snapshot.raw !== null && initial.every((id) => eligible.has(id)) ? initial : undefined
      let targets = [...options.targets]
      while (true) {
        while (!models) {
          draw(picker.lines(process.stdout.columns || 80, process.stdout.rows || 24, unicodeEnabled()))
          const key = await next()
          if (!key) {
            return
          }

          models = picker.key(key.name ?? "", key.sequence)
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
            const labels = [...options.targets.map((id) => `${targets.includes(id) ? "[x]" : "[ ]"} ${id}`), "Done"]
            draw(["Choose clients", "Space: toggle; Enter: review", ...labels.map((label, i) => `${i === position ? ">" : " "} ${label}`), "Ctrl-C: cancel"])
          } else {
            const view = reviewPage(summary, prepared.plan, page, position, width, height)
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
    console.log([...changeSummary(previous, prepared.models), "If applied to clients:", ...destinations(prepared.plan, true)].join("\n"))
    consent = { ...prepared, apply: Boolean(options.setup || options.apply) }
  }

  if (!consent) {
    console.log("Cancelled. No settings changed.")
    return
  }

  await writeModelSelection(document, consent.models)
  console.log("Model selection saved. A running relay picks it up for new requests.")
  if (!consent.apply) {
    console.log("Client settings unchanged. Run copilot-relay setup to apply later.")
    return
  }

  const outcomes = await applyClientSetup(consent.plan)
  console.log(renderSetupOutcomes(outcomes, printableCell(baseUrl), colorEnabled()).join("\n"))
  for (const outcome of outcomes) {
    if (outcome.detail) {
      console.log(`${outcome.target}: ${printableCell(outcome.detail)}`)
    }

    if (outcome.status === "applied" || outcome.status === "unchanged") {
      await recordSetupSelection(outcome.target, consent.models).catch(() => {
        console.error(`Verified ${outcome.target}, but could not record its setup status.`)
        process.exitCode = 2
      })
    }
  }

  for (const note of renderSetupNotes(outcomes)) {
    console.log(note)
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
    console.error(error instanceof FileConflictError || error instanceof SelectionError ? printableCell(error.message) : "Could not complete the selection. Check settings files and retry.")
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
  },
  async run({ rawArgs }) {
    if (rawArgs.some((arg) => arg.startsWith("-") && arg !== "--apply")) {
      console.error("Unknown selection option. See copilot-relay models select --help.")
      process.exitCode = 1
      return
    }

    await runSelection({ ids: rawArgs.filter((arg) => arg !== "--apply"), apply: rawArgs.includes("--apply"), targets: setupTargets })
  },
})

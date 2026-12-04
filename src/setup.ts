// Client setup command and human-readable per-target outcomes.
import { defineCommand } from "citty"

import { isSetupTarget, setupTargets, type SetupOutcome, type SetupTarget } from "~/lib/client-setup"
import { homeRelative } from "~/lib/paths"
import { columnWidths, displayWidth, heading, mark, renderTable, unicodeEnabled } from "~/lib/terminal"
import type { MarkState, TableColumn, TerminalTone } from "~/lib/terminal"

interface SetupRow {
  client: string
  state: MarkState
  result: string
  detail: string
}

const states: Record<SetupOutcome["status"], MarkState> = {
  applied: "ok", unchanged: "ok", manual: "warn", overridden: "warn", skipped: "off", failed: "fail",
}

const setupRow = (outcome: SetupOutcome): SetupRow => ({
  client: outcome.target,
  state: states[outcome.status],
  result: outcome.status,
  detail: outcome.detail || homeRelative(outcome.path),
})

const resultTones: Record<MarkState, TerminalTone> = { ok: "good", fail: "bad", warn: "warning", off: "muted" }

// A table line's budget: a two-space indent and a two-space gutter between columns.
const lineWidth = 80
const indent = 2
const gutter = 2

/** The outcome of each client as a heading and a table. Kept free of IO, so it is tested directly. */
export const renderSetupOutcomes = (
  outcomes: Array<SetupOutcome>,
  baseUrl: string,
  color = false,
  unicode = unicodeEnabled(),
): Array<string> => {
  const rows = outcomes.map(setupRow)
  const leading: Array<TableColumn<SetupRow>> = [
    { header: "CLIENT", align: "left", cell: (row) => row.client },
    { header: "RESULT", align: "left", cell: (row) => `${mark(row.state, unicode)} ${row.result}`, tone: (row) => resultTones[row.state] },
  ]
  // DETAIL gets what CLIENT and RESULT leave on an 80-column line, past the indent and the gutters.
  const used = columnWidths(leading, rows).reduce((sum, width) => sum + width, 0)
  const detailWidth = Math.max(lineWidth - indent - gutter * leading.length - used, displayWidth("DETAIL"))

  return [
    heading("Client setup", baseUrl, color, unicode),
    "",
    ...renderTable([
      ...leading,
      { header: "DETAIL", align: "left", cell: (row) => row.detail, maxWidth: detailWidth, cutMarker: unicode ? "…" : ">" },
    ], rows, color),
  ]
}

/** What to do after an update for the change to take effect, in lines of at most 80 columns. */
export const renderSetupNotes = (outcomes: Array<SetupOutcome>): Array<string> => {
  const notes: Array<string> = []

  if (outcomes.some((outcome) => outcome.target === "claude-code-cli" && outcome.status === "applied")) {
    notes.push("Restart Claude Code and use /model to choose a saved model.")
  }

  if (outcomes.some((outcome) => outcome.target === "copilot-cli" && outcome.status === "applied")) {
    notes.push("Restart Copilot CLI and use /model to choose a saved relay model.")
  }

  if (outcomes.some((outcome) => outcome.target === "claude-code-app" && outcome.status === "applied")) {
    notes.push(
      "Quit and reopen the Claude app; it reads this setup at launch",
      "and may rewrite it while running.",
    )
  }

  if (outcomes.some((outcome) => outcome.target.startsWith("codex") && outcome.status === "applied")) {
    notes.push("Restart Codex and the Codex app to load the new config.")
  }

  return notes
}

/** The targets named on the command line, or every target when none is named. */
export const parseSetupTargets = (names: Array<string>): Array<SetupTarget> => {
  if (names.length === 0) {
    return [...setupTargets]
  }

  const unknown = names.filter((name) => !isSetupTarget(name))
  if (unknown.length > 0) {
    throw new Error(`Unknown setup target. Use ${setupTargets.join(", ")}.`)
  }

  return names as Array<SetupTarget>
}

export const setup = defineCommand({
  meta: {
    name: "setup",
    description: "Review selected models and configure supported clients, or show manual steps.",
  },
  args: {
    targets: {
      type: "positional",
      required: false,
      description: `Clients to set up: ${setupTargets.join(", ")}. Default: all.`,
    },
    yes: {
      type: "boolean",
      description: "Apply the configured models without a prompt or device login.",
    },
    force: {
      type: "boolean",
      description: "Also set up a client that has not run on this machine yet.",
    },
  },
  async run({ args, rawArgs }) {
    try {
      if (rawArgs.some((arg) => arg.startsWith("-") && arg !== "--force" && arg !== "--yes")) {
        throw new Error("Unknown setup option. See copilot-relay setup --help.")
      }

      const targets = parseSetupTargets(args._.map(String))
      const { runSelection } = await import("./models-select")
      await runSelection({ setup: true, targets, yes: Boolean(args.yes), force: Boolean(args.force), namedTargets: args._.length > 0 })
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Could not set up clients.")
      process.exitCode = 1
    }
  },
})

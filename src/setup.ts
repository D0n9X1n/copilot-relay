// Client setup command and human-readable per-target outcomes.
import { isDeepStrictEqual } from "node:util"
import { defineCommand } from "citty"

import { isSetupTarget, setupTargets, type SetupOutcome, type SetupTarget } from "~/lib/client-setup"
import { homeRelative } from "~/lib/paths"
import { boldText, colorText, heading, mark, printableCell, unicodeEnabled, wrapText } from "~/lib/terminal"
import type { MarkState, TerminalTone } from "~/lib/terminal"

const wiki = "https://github.com/D0n9X1n/copilot-relay/wiki/"
const clients: Record<SetupTarget, { name: string; guide: string; next: string }> = {
  "claude-code-cli": { name: "Claude Code CLI", guide: "EN-Models#claude-code-cli", next: "Restart Claude Code and use /model to choose a saved model." },
  "claude-code-app": { name: "Claude Desktop", guide: "EN-Models#claude-desktop", next: "Reopen Claude Desktop and check its model picker." },
  "codex-cli": { name: "Codex CLI", guide: "EN-Codex#set-up-codex", next: "Restart Codex CLI to load the model catalog." },
  "codex-app": { name: "Codex app", guide: "EN-Codex#set-up-codex", next: "Reopen the Codex app to load the model catalog." },
  "copilot-cli": { name: "Copilot CLI", guide: "EN-Copilot-App#set-up-copilot-cli", next: "Restart Copilot CLI and use /model to choose a saved relay model." },
  "copilot-app": { name: "GitHub Copilot app", guide: "EN-Copilot-App#copilot-app", next: "Refresh model discovery in the GitHub Copilot app." },
}
const states: Record<SetupOutcome["status"], MarkState> = {
  applied: "ok", unchanged: "ok", manual: "warn", overridden: "warn", skipped: "off", failed: "fail",
}
const resultTones: Record<MarkState, TerminalTone> = { ok: "good", fail: "bad", warn: "warning", off: "muted" }
const reasons: Record<SetupOutcome["status"], string> = {
  applied: "Settings saved.", unchanged: "Settings already match.", manual: "A manual step is needed.",
  overridden: "Another setting takes precedence.", skipped: "Setup did not apply.", failed: "Could not safely finish setup.",
}

interface ResultGroup {
  row: SetupOutcome
  name: string
  next: string
  guide: string
}

// Both Codex targets use the same writer. Never collapse a difference in path, reason or status.
const resultGroups = (rows: SetupOutcome[]): ResultGroup[] => {
  const groups: ResultGroup[] = []
  for (const row of rows) {
    const { target, ...result } = row
    const other = target === "codex-cli" ? "codex-app" : "codex-cli"
    const shared = target.startsWith("codex-") && groups.find(({ row: { target: previous, ...outcome } }) => previous === other && isDeepStrictEqual(result, outcome))
    if (shared) {
      shared.name = "Codex CLI and app"
      shared.next = "Restart your Codex client to load the shared model catalog."
    } else {
      groups.push({ row, ...clients[target] })
    }
  }

  return groups
}

const omissionNote = (models: string[] = []): string => {
  if (models.length === 1) {
    return ` Omitted: ${models[0]}.`
  }

  return models.length ? ` ${models.length} models omitted.` : ""
}

// Only a manual Desktop outcome carries a prepared import, not an installed app profile.
const hasImport = (row: SetupOutcome): boolean => row.target === "claude-code-app" && row.status === "manual" && Boolean(row.path)

const nextAction = ({ row, name, next }: ResultGroup): string => {
  if (row.action) {
    return `${name}: ${row.action}`
  }

  switch (row.status) {
    case "overridden": return `${name}: review the conflicting overrides before retrying setup.`
    case "skipped": return `${name}: check client detection and model eligibility, then retry.`
    case "failed": return `${name}: inspect the files and retry setup with --details.`
    case "manual":
      if (row.target === "copilot-app") {
        return `${name}: add the provider in Settings > Model providers.`
      }

      if (row.target === "claude-code-app") {
        return `${name}: follow the gateway setup steps in the guide.`
      }

      return `${name}: follow the manual steps in the guide.`
    default:
      return row.omittedModels?.length ? `${next} See --details for omissions.` : next
  }
}

/** A post-apply report; plans and save-only reviews have neither these actions nor Wiki links. */
export const renderSetupReport = (
  outcomes: SetupOutcome[], baseUrl: string,
  { width = 80, color = false, unicode = unicodeEnabled(), details = false } = {},
): string[] => {
  const columns = Math.max(1, width)
  const groups = resultGroups(outcomes)
  const lines = wrapText(heading("Client setup", baseUrl, false, unicode), columns).map((line) => boldText(line, color))
  for (const { row, name } of groups) {
    const state = states[row.status]
    const status = `${mark(state, unicode)} ${row.status}`
    const summary = (row.summary || reasons[row.status]) + omissionNote(row.omittedModels)
    for (const line of wrapText(`${name} ${status}: ${summary}`, columns)) {
      lines.push(line.replace(status, colorText(status, resultTones[state], color)))
    }
  }

  const linked = new Set<string>()
  const attention = ({ row }: ResultGroup) => states[row.status] !== "ok" || Boolean(row.omittedModels?.length)
  for (const section of [true, false]) {
    const items = groups.filter((group) => attention(group) === section)
    if (items.length) {
      lines.push("", heading(section ? "Needs attention" : "Next steps", undefined, color))
    }

    for (const group of items) {
      lines.push(...wrapText(nextAction(group), columns))
      if (hasImport(group.row)) {
        lines.push(printableCell(group.row.path))
      }

      if (!linked.has(group.guide)) {
        // Keep the entire URL copyable even in a narrow terminal.
        lines.push(wiki + group.guide)
        linked.add(group.guide)
      }
    }
  }

  if (details) {
    const diagnostics: string[] = []
    for (const { row, name } of groups) {
      const fields = [!hasImport(row) && row.path && homeRelative(row.path), row.detail, row.omittedModels?.length && `Omitted: ${row.omittedModels.join(", ")}`].filter(Boolean)
      if (fields.length) {
        diagnostics.push(...wrapText(`${name}: ${fields.join("; ")}`, columns))
      }
    }

    if (diagnostics.length) {
      lines.push("", heading("Details", undefined, color), ...diagnostics)
    }
  }

  const backups = outcomes.flatMap((row) => row.backups ?? []).filter((pair, i, all) =>
    all.findIndex((other) => other.copy === pair.copy && other.original === pair.original) === i)
  if (backups.length) {
    lines.push("")
    if (details) {
      lines.push(heading("Restore originals", undefined, color), ...wrapText("Close the client (or stop the relay), then copy each backup back to its original path.", columns))
      for (const { copy, original } of backups) {
        lines.push("Backup:", printableCell(copy), "Restore to:", printableCell(original))
      }
    } else {
      lines.push(...wrapText("First originals are kept in:", columns), "~/.copilot-relay/backups/", ...wrapText("To restore, close the client and copy its original settings back.", columns))
    }
  }

  return lines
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
    details: {
      type: "boolean",
      description: "Show file paths and technical reasons after applying client setup.",
    },
    force: {
      type: "boolean",
      description: "Also set up a client that has not run on this machine yet.",
    },
  },
  async run({ args, rawArgs }) {
    try {
      if (rawArgs.some((arg) => arg.startsWith("-") && !["--force", "--yes", "--details"].includes(arg))) {
        throw new Error("Unknown setup option. See copilot-relay setup --help.")
      }

      const targets = parseSetupTargets(args._.map(String))
      const { runSelection } = await import("./models-select")
      await runSelection({ setup: true, targets, details: Boolean(args.details), yes: Boolean(args.yes), force: Boolean(args.force), namedTargets: args._.length > 0 })
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Could not set up clients.")
      process.exitCode = 1
    }
  },
})

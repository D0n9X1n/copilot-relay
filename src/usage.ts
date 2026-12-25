// `copilot-relay usage`: the Copilot plan and quota GitHub reports for the stored GitHub token, or
// with --by, tokens and estimated cost from the relay's own local records.
import { defineCommand } from "citty"

import { readExistingAppConfig } from "~/lib/app-config"
import { CacheUsageError } from "~/lib/cache-report"
import { colorEnabled, terminalText } from "~/lib/terminal"
import { CopilotUsageError, loadCopilotUsage, renderCopilotUsage } from "~/lib/usage"
import { buildUsageRows, renderUsageReport, resolveUsageOptions, type UsageReportOptions } from "~/lib/usage-report"
import { UsageTotalsError } from "~/lib/usage-totals"

// stdout, never the logger: neither report writes a file, the log included.
const printUsageReport = async (options: UsageReportOptions, json: boolean): Promise<void> => {
  if (options.view === "day") {
    try {
      options.dailyBudgetUsd = (await readExistingAppConfig())?.dailyBudgetUsd
    } catch {
      // Config diagnostics can contain user input. The totals are still worth showing.
      console.error("Warning: daily budget unavailable; could not read config.yaml.")
    }
  }

  const rows = await buildUsageRows(options)
  console.log(json ? JSON.stringify(rows, null, 2) : renderUsageReport(rows, options, colorEnabled()).join("\n"))
}

export const usage = defineCommand({
  meta: {
    name: "usage",
    description: "Show the Copilot plan and quota left, or with --by, tokens and estimated cost from local records.",
  },
  args: {
    by: {
      description: "Show tokens and estimated cost by model, day or session, from local records. Contacts nothing.",
      type: "string",
    },
    since: {
      description: "With --by, the start of the window: a duration such as 6h or 2d, or an ISO date or time. Without it, the last 30 days, or every retained log by session.",
      type: "string",
    },
    json: {
      description: "Print the plan and quota as a JSON object, or the --by rows as a JSON array.",
      type: "boolean",
    },
  },
  async run({ args }) {
    try {
      const options = resolveUsageOptions(args, new Date())
      if (options !== undefined) {
        await printUsageReport(options, Boolean(args.json))
        return
      }

      const report = await loadCopilotUsage()

      if (args.json) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(renderCopilotUsage(report, colorEnabled()).join("\n"))
      }
    } catch (error) {
      // Reported here rather than thrown. citty prints a thrown error with consola.error, which
      // src/lib/log.ts also writes to the log file. loadCopilotUsage turns every failure it expects
      // into a CopilotUsageError, and the --by reports have an error of their own for a flag and for
      // the totals file. Any other error is named but not quoted, so no text it carries reaches the
      // terminal.
      if (error instanceof CopilotUsageError || error instanceof CacheUsageError || error instanceof UsageTotalsError) {
        console.error(error.message)
      } else {
        const name = error instanceof Error ? error.name : typeof error
        console.error(terminalText(`Could not show the Copilot usage: unexpected ${name}.`))
      }

      process.exitCode = 1
    }
  },
})

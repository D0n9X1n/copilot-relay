// `copilot-relay cache`: prompt-cache hit rate per model and upstream route, read from local logs.
import { defineCommand } from "citty"

import { readExistingAppConfig } from "~/lib/app-config"
import {
  buildCacheReport,
  CacheUsageError,
  defaultGoal,
  renderCacheReport,
  resolveCacheOptions,
} from "~/lib/cache-report"
import { defaultModelRouting } from "~/lib/models"
import { paths } from "~/lib/paths"
import { colorDepth, terminalText, unicodeEnabled } from "~/lib/terminal"

export const cache = defineCommand({
  meta: {
    name: "cache",
    description: "Show prompt-cache hit rates per model and upstream route, read from local logs.",
  },
  args: {
    hourly: {
      description: "Show the trend by local hour. Covers the last 24 hours unless --since is given.",
      type: "boolean",
    },
    daily: {
      description: "Show the trend by local day. Covers every retained day unless --since is given.",
      type: "boolean",
    },
    timeline: {
      description: "Show a colored hit-rate timeline per model by observed local hour, or by day with --daily.",
      type: "boolean",
    },
    since: {
      description:
        "Start of the window: a duration such as 6h or 2d, or an ISO date or time. Without it, the summary covers the last 24 hours.",
      type: "string",
    },
    model: {
      description: "Only count models whose name contains this text, ignoring case.",
      type: "string",
    },
    json: {
      description: "Print the rows as a JSON array.",
      type: "boolean",
    },
    goal: {
      default: String(defaultGoal),
      description: "Hit-rate goal in percent, with at most two decimals. A hit rate below it is marked ✗ (x without unicode) and shown in red.",
      type: "string",
    },
  },
  async run({ args }) {
    try {
      const options = resolveCacheOptions(args, new Date())
      if (options.view === "summary") {
        try {
          options.selectedIds = (await readExistingAppConfig())?.models ?? defaultModelRouting.models
        } catch {
          // Config diagnostics can contain user input. Keep historical evidence usable and stdout clean.
          console.error("Warning: selected models unavailable; could not read config.yaml. Showing observed rows only.")
        }
      }

      const rows = await buildCacheReport(options)

      // stdout, never the logger: this command reads the log file and must not append to it.
      if (args.json) {
        console.log(JSON.stringify(rows, null, 2))
      } else {
        const depth = colorDepth()
        console.log(renderCacheReport(rows, options, depth !== 0, unicodeEnabled(), process.stdout.columns, depth).join("\n"))
      }
    } catch (error) {
      // Reported here rather than thrown. citty prints a thrown error with consola.error, which
      // src/lib/log.ts also writes to the log file, and this command only reads that file.
      if (error instanceof CacheUsageError) {
        console.error(error.message)
      } else {
        const detail = error instanceof Error ? error.message : String(error)
        console.error(terminalText(`Could not build the cache report from ${paths.logsDir}: ${detail}`))
      }

      process.exitCode = 1
    }
  },
})

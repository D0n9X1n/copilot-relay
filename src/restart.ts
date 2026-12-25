// `copilot-relay restart`: stop stale local relay processes, then start normally.
import { defineCommand } from "citty"

import { readSelectionDocument } from "~/lib/app-config"
import { readBackgroundJob } from "~/lib/background-job"
import { readProxyConfig } from "~/lib/config"
import { reportYoungGeneration } from "~/lib/heap"
import { cleanupLogs, log, setLogLevel } from "~/lib/log"
import { stopExistingRelay } from "~/lib/lifecycle"
import { startInBackground } from "./background"
import { prepareStartup, startRelay } from "./start"
import { describeStopped } from "./stop"

export const restart = defineCommand({
  meta: {
    name: "restart",
    description: "Stop any existing copilot-relay instance and start a new one.",
  },
  async run() {
    // Read first without changing it, so an invalid config stops here and nothing is touched.
    await readSelectionDocument()
    if (await readBackgroundJob()) {
      await startInBackground({ restart: true })
      return
    }

    // Relaunches here, before anything is stopped, so the old relay is stopped exactly once.
    const { appConfig, youngGeneration } = await prepareStartup()
    setLogLevel(appConfig.logLevel)
    // Reported before the stop, so a stop that fails cannot hide a failed relaunch.
    reportYoungGeneration(youngGeneration, appConfig.youngGenerationMiB)
    await cleanupLogs(appConfig.logRetentionDays)

    // The same outcome line stop prints.
    const outcome = describeStopped(await stopExistingRelay(readProxyConfig(appConfig)))
    if (outcome !== undefined) {
      log.info(outcome)
    }

    log.info("Starting copilot-relay")

    await startRelay(appConfig)
  },
})

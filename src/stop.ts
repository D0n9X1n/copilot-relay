// `copilot-relay stop`: terminate all detected local relay server instances.
import { defineCommand } from "citty"

import { readSelectionDocument } from "~/lib/app-config"
import { readProxyConfig } from "~/lib/config"
import { cleanupLogs, log, setLogLevel } from "~/lib/log"
import { BackgroundJobError, unloadBackgroundJob } from "~/lib/background-job"
import { stopExistingRelay } from "~/lib/lifecycle"
import { removeStatusIcon } from "~/lib/status-icon"

// The outcome line. When nothing was stopped there is none: the search has already said it found
// no relay.
export const describeStopped = (pids: Array<number>): string | undefined => {
  if (pids.length === 0) {
    return undefined
  }

  return `Stopped copilot-relay (${pids.length === 1 ? "pid" : "pids"} ${pids.join(", ")})`
}

export const stop = defineCommand({
  meta: {
    name: "stop",
    description: "Stop all detected copilot-relay server instances.",
  },
  async run() {
    // A daemon can still be serving its last valid settings after a bad edit.
    // Config is only a port hint for stop; never let it block verified discovery.
    const document = await readSelectionDocument().catch(() => {
      log.error("Could not read config; stopping only verified relay processes without a port hint.")
      return undefined
    })

    const appConfig = document?.config
    if (appConfig) {
      setLogLevel(appConfig.logLevel)
      await cleanupLogs(appConfig.logRetentionDays).catch(() => {
        log.error("Could not clean up logs; continuing to stop verified relay processes.")
      })
    }

    // The job goes first, or the system would start the relay again. A job that will not go must not
    // keep the relays from being stopped.
    const removed = await unloadBackgroundJob(true).catch((error: unknown) => {
      log.error(error instanceof BackgroundJobError ? error.message : "Could not remove the background job:", ...(error instanceof BackgroundJobError ? [] : [error]))
      process.exitCode = 1
      return false
    })

    const stopped = await stopExistingRelay(appConfig ? readProxyConfig(appConfig) : {})
    await removeStatusIcon().catch(() => log.error("Could not remove the status icon."))
    const outcome = describeStopped(stopped)
    if (outcome !== undefined) {
      log.info(outcome)
    }

    if (removed) {
      log.info("Removed the background job. To bring it back: copilot-relay start --background")
    }
  },
})

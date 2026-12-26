// `copilot-relay start --background`, and `restart` once that job exists: hands the relay to the
// operating system and waits until it answers.
import fs from "node:fs/promises"
import net from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import { getRelayBaseUrl } from "~/lib/address"
import { readSelectionDocument } from "~/lib/app-config"
import { readStoredGitHubToken, setupProxyAuth } from "~/lib/auth"
import { BackgroundJobError, findOtherJobs, loadBackgroundJob, readBackgroundJob, readJobCommand, unloadBackgroundJob } from "~/lib/background-job"
import { readProxyConfig, type ProxyConfig } from "~/lib/config"
import { findRelayOnPort, stopExistingRelay } from "~/lib/lifecycle"
import { log } from "~/lib/log"
import { getLogPath, homeRelative } from "~/lib/paths"
import { checkHealth } from "~/lib/relay-probe"
import { printableCell } from "~/lib/terminal"
import { configureUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { readStartupConfig } from "./start"

// A start checks Copilot before it listens, and can retry a bad network for this long.
const startTimeoutMs = 90_000

const isPortFree = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })

// The last error the relay logged since `since`, which is why it did not start. Only the end of the
// log is read, because a day's log can be large.
export const readStartFailure = async (since: string): Promise<string | undefined> => {
  const file = await fs.open(getLogPath()).catch(() => undefined)
  if (file === undefined) {
    return undefined
  }

  try {
    const { size } = await file.stat()
    const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(64 * 1024), position: Math.max(0, size - 64 * 1024) })
    const line = buffer.toString("utf8", 0, bytesRead).split("\n")
      .findLast((entry) => entry >= since && entry.slice(since.length).startsWith(" error "))
    return line && printableCell(line.slice(since.length + 7)).slice(0, 300)
  } finally {
    await file.close()
  }
}

// Healthy, and answered by a relay rather than by another program that took the port.
const waitUntilHealthy = async (config: ProxyConfig): Promise<boolean> => {
  const baseUrl = getRelayBaseUrl(config.host, config.port)
  const deadline = Date.now() + startTimeoutMs
  let wasRunning = false
  while (Date.now() < deadline) {
    if ((await checkHealth(baseUrl)).result.ok && await findRelayOnPort(config)) {
      return true
    }

    // A query that fails says nothing new about the job.
    const running = await readBackgroundJob().then((job) => job?.running ?? false, () => wasRunning)
    if (wasRunning && !running) {
      return false
    }

    wasRunning ||= running
    await sleep(500)
  }

  return false
}

const start = async (restart: boolean): Promise<void> => {
  const command = readJobCommand()
  // Everything that can refuse comes first and changes nothing.
  const { config: savedConfig } = await readSelectionDocument()
  if (!restart) {
    if ((await readBackgroundJob())?.running) {
      log.info("The relay already runs in the background. After an upgrade, run: copilot-relay restart")
      return
    }

    const others = await findOtherJobs()
    if (others.length > 0) {
      throw new BackgroundJobError(`Another job already mentions copilot-relay: ${others.map(printableCell).join(", ")}. Remove it first; it was left unchanged.`)
    }
  }

  // On a restart the port may be held by the relay that is about to be replaced.
  const { host, port } = savedConfig
  if (!await isPortFree(host, port) && !(restart && await findRelayOnPort({ host, port }))) {
    throw new BackgroundJobError(`Port ${port} is in use. If a relay runs in another terminal, run copilot-relay stop first.`)
  }

  const appConfig = await readStartupConfig()
  const config = readProxyConfig(appConfig)
  if (await readStoredGitHubToken() === undefined) {
    configureUpstreamDispatcher(appConfig.upstreamProxy)
    await setupProxyAuth(config)
  }

  if (appConfig.upstreamProxy === "env") {
    log.info("upstreamProxy is env, but a background job does not see this terminal's proxy variables: set a URL in config.yaml")
  }

  await unloadBackgroundJob(false)
  if (restart) {
    await stopExistingRelay(config)
  }

  const since = new Date().toISOString()
  await loadBackgroundJob(command)
  log.info("Starting the relay in the background; it checks Copilot first")
  if (!await waitUntilHealthy(config)) {
    // A job that worked before stays: the system tries again every minute, for example until the
    // network is back.
    if (!restart) {
      await unloadBackgroundJob(true)
    }

    const outcome = restart ? "The relay did not start yet; the background job tries again every minute" : "The relay did not start, so the background job was removed"
    const reason = await readStartFailure(since)
    throw new BackgroundJobError(`${outcome}. ${reason ? `Reason: ${reason}` : `See ${homeRelative(getLogPath())}`}`)
  }

  log.info(`copilot-relay runs in the background on ${getRelayBaseUrl(config.host, config.port)}, starts at login and restarts after a crash`)
  log.info("Check it with copilot-relay status; end it with copilot-relay stop")
  if (process.platform === "linux") {
    log.info("To keep it running while you are logged out: loginctl enable-linger")
  }
}

export const startInBackground = async (options: { restart?: boolean } = {}): Promise<void> => {
  try {
    await start(options.restart === true)
  } catch (error) {
    if (!(error instanceof BackgroundJobError)) {
      throw error
    }

    log.error(error.message)
    process.exitCode = 1
  }
}

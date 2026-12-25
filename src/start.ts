// `copilot-relay start`: loads config, validates upstream access, and starts the local Claude Code proxy.
import { statSync } from "node:fs"
import type { AddressInfo } from "node:net"

import { type ServerType } from "@hono/node-server"
import { defineCommand } from "citty"

import { getRelayBaseUrl, isLoopbackHost } from "~/lib/address"
import { setupProxyAuth } from "~/lib/auth"
import { normalizeThinkEffort, readAppConfig, watchAppConfig, type AppConfig } from "~/lib/app-config"
import { readProxyConfig } from "~/lib/config"
import { applyYoungGeneration, reportYoungGeneration, type YoungGenerationOutcome } from "~/lib/heap"
import { clearRelayPidFile, writeRelayPidFile, relayProcessTitle } from "~/lib/lifecycle"
import { cleanupLogs, flushLogs, log, registerLogSecret, setLogLevel } from "~/lib/log"
import { paths } from "~/lib/paths"
import { cleanupCaptures, flushCaptures } from "~/lib/request-trace"
import { defaultReasoningEffort, getSelectedModelIds, getUpstreamModelIds } from "~/lib/models"
import { getCachedCopilotModel } from "~/copilot/models"
import { validateUpstream } from "~/lib/preflight"
import { formatUpstreamProxyForDisplay, formatUrlForDisplay, registerSensitiveOrigin } from "~/lib/redact"
import { runtimeState } from "~/lib/state"
import { printableCell, terminalText } from "~/lib/terminal"
import { loadedTokenizers, preloadTokenizers } from "~/lib/tokenizer"
import { configureUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { setDailyBudget, startUsageTotals, stopUsageTotals } from "~/lib/usage-totals"
import { appVersion } from "~/lib/version"
import { startServer } from "~/server"
import { startInBackground } from "./background"
import { checkHealth } from "./status"

/**
 * Narrows the server to one that can close connections directly.
 *
 * `ServerType` from @hono/node-server is a union that includes `Http2Server`,
 * which has neither method, so this cannot be a plain property access. The relay
 * runs over HTTP/1.1 in practice; the guard keeps the HTTP/2 case correct rather
 * than assumed.
 */
interface ConnectionClosable {
  closeAllConnections: () => void
  closeIdleConnections: () => void
}

const canCloseConnections = (
  server: ServerType,
): server is ServerType & ConnectionClosable =>
  typeof (server as Partial<ConnectionClosable>).closeIdleConnections
    === "function"
  && typeof (server as Partial<ConnectionClosable>).closeAllConnections
    === "function"

/**
 * The startup warning for a listener that other machines may reach without a key.
 *
 * A warning rather than a refusal, so an existing `host: 0.0.0.0` setup keeps
 * working after an upgrade. It names the apiKey setting and never prints a key.
 */
export const unauthenticatedListenerWarning = (
  config: Pick<AppConfig, "apiKey" | "host" | "port">,
): string | undefined => {
  if (config.apiKey || isLoopbackHost(config.host)) {
    return undefined
  }

  return terminalText(
    `apiKey is empty and host ${config.host} is not a loopback address: any client that can reach port ${config.port} can consume your Copilot usage. Set apiKey in ${paths.configPath}, or bind host to 127.0.0.1.`,
  )
}

/**
 * The warning for a config.yaml that other local users can access while it holds the apiKey.
 *
 * A new config.yaml is created 0600, but an existing one keeps its mode, and the relay never
 * changes the mode of the user's own file. stat follows a symlink, so the mode checked is the
 * target's. Windows has no POSIX mode bits. It never prints a key.
 */
export const exposedConfigWarning = (
  config: Pick<AppConfig, "apiKey">,
  configPath = paths.configPath,
): string | undefined => {
  if (!config.apiKey || process.platform === "win32") {
    return undefined
  }

  let mode: number
  try {
    mode = statSync(configPath).mode & 0o777
  } catch {
    return undefined
  }

  if ((mode & 0o077) === 0) {
    return undefined
  }

  return terminalText(
    `${configPath} holds the apiKey and has mode ${mode.toString(8).padStart(4, "0")}, which lets other local users access it. Run chmod 600 ${configPath}.`,
  )
}

export const readStartupConfig = (onConverted?: () => void): Promise<AppConfig> => readAppConfig((backup, config) => {
  registerLogSecret(config.apiKey)
  console.error([
    "Converted config.yaml. Original saved at:",
    printableCell(backup),
    "To restore, stop the relay and copy this file back to config.yaml.",
  ].join("\n"))
  onConverted?.()
})

/**
 * Reads the startup config and applies youngGenerationMiB, once per command. When the process
 * relaunches, this does not return. It runs before anything is opened or stopped, because the
 * relaunch keeps only stdio and runs no exit handlers. A start that converted config.yaml has
 * printed where the original is saved, and a relaunch could drop that notice from a pipe, so it
 * keeps Node's sizing until the next start.
 */
export const prepareStartup = async (): Promise<{ appConfig: AppConfig; youngGeneration: YoungGenerationOutcome }> => {
  let converted = false
  const appConfig = await readStartupConfig(() => {
    converted = true
  })
  const youngGeneration = applyYoungGeneration(appConfig.youngGenerationMiB, { defer: converted })

  return { appConfig, youngGeneration }
}

export async function startRelay(
  appConfig?: AppConfig,
  youngGeneration?: YoungGenerationOutcome,
  // Makes the relay private to one launch: it gets the port instead of the pid file, so status, stop
  // and start never take it for the main relay, and later config edits cannot cut its session off.
  onPrivatePort?: (port: number) => void,
): Promise<void> {
  if (appConfig === undefined) {
    ({ appConfig, youngGeneration } = await prepareStartup())
  }

  appConfig = {
    ...appConfig,
    thinkEffort: normalizeThinkEffort(appConfig.thinkEffort) ?? defaultReasoningEffort,
  }

  setLogLevel(appConfig.logLevel)

  // Reported first, so no later startup failure can hide a failed relaunch. restart reports its
  // own outcome before it stops the old relay and passes none here.
  if (youngGeneration !== undefined) {
    reportYoungGeneration(youngGeneration, appConfig.youngGenerationMiB)
  }

  await cleanupLogs(appConfig.logRetentionDays)
  await cleanupCaptures(appConfig.logRetentionDays)

  // Built once, before the first token or preflight call. applyRuntimeConfig never rebuilds it,
  // so upstreamProxy, like host and port, takes effect on restart.
  configureUpstreamDispatcher(appConfig.upstreamProxy)

  const config = readProxyConfig(appConfig)

  const applyRuntimeConfig = (nextConfig: AppConfig) => {
    // Hot reload updates behavior for future requests; it intentionally does
    // not rebind the already-listening socket when host or port changes, and
    // does not rebuild the upstream dispatcher when upstreamProxy changes.
    //
    // The redaction policy is registered here rather than once at startup, so a
    // base URL introduced by a later edit is covered too. Registration is
    // additive and never removes a previous origin: a request against the old
    // base URL can still be in flight when the config changes, and its error
    // must stay redacted on its way to the log.
    registerSensitiveOrigin(nextConfig.copilotBaseUrl)
    // The inbound apiKey, for the same reasons: registered before anything can log it, and a key
    // replaced by a reload stays redacted.
    registerLogSecret(nextConfig.apiKey)

    setLogLevel(nextConfig.logLevel)
    void cleanupLogs(nextConfig.logRetentionDays)
      .catch(() => log.error("Log retention failed; existing logs retained."))
    void cleanupCaptures(nextConfig.logRetentionDays)

    // Checked before runtimeState.debug is updated below, so the warning appears
    // when debug capture switches on rather than on every reload.
    if (nextConfig.logLevel === "debug" && !runtimeState.debug) {
      // Two lines, so the warning fits a terminal beside the log prefix.
      log.info("Debug capture stores full request and response bodies privately.")
      log.info("Prompts may contain secrets: review a capture before sharing it.")
    }

    runtimeState.debug = nextConfig.logLevel === "debug"
    runtimeState.thinkEffort = nextConfig.thinkEffort
    config.copilotBaseUrl = nextConfig.copilotBaseUrl
    runtimeState.upstreamBaseUrl = nextConfig.copilotBaseUrl
    config.host = nextConfig.host
    config.port = nextConfig.port
    config.upstreamTimeoutMs = nextConfig.upstreamTimeoutSeconds * 1000
    config.webSearchBackend = nextConfig.webSearchBackend
    config.claudeUpstreamApi = nextConfig.claudeUpstreamApi
    // Admission reads this for every request, so a changed key applies to the next one.
    config.apiKey = nextConfig.apiKey
    config.captureFailures = nextConfig.captureFailures
    setDailyBudget(nextConfig.dailyBudgetUsd)
    runtimeState.modelRouting = { models: nextConfig.models }
  }

  // Not for a private relay, which stop must not take for the main one. On Windows this would only
  // rename the terminal's window.
  if (!onPrivatePort && process.platform !== "win32") {
    process.title = relayProcessTitle
  }

  applyRuntimeConfig(appConfig)

  log.info(`Log level: ${appConfig.logLevel}`)
  log.info(`Default think effort: ${appConfig.thinkEffort}`)
  log.info(`Upstream timeout: ${appConfig.upstreamTimeoutSeconds}s`)
  if (appConfig.upstreamProxy !== undefined) {
    log.info(`Upstream proxy: ${formatUpstreamProxyForDisplay(appConfig.upstreamProxy)}`)
  }

  // At error level, so they show whatever logLevel is set.
  const listenerWarning = unauthenticatedListenerWarning(appConfig)
  if (listenerWarning) {
    log.error(listenerWarning)
  }

  const configWarning = exposedConfigWarning(appConfig)
  if (configWarning) {
    log.error(configWarning)
  }

  // Aborted on shutdown, so a stalled GitHub user lookup cannot keep the process alive.
  const loginLookup = new AbortController()
  const authSession = await setupProxyAuth(config, { loginSignal: loginLookup.signal })

  try {
    await validateUpstream(config, appConfig.thinkEffort)
  } catch (error) {
    log.error("Startup preflight failed:", error)
    await flushLogs()
    process.exit(1)
  }

  log.info(`Models: ${getSelectedModelIds().join(", ")}`)

  // Preflight has read each model's tokenizer from the catalog. Loading them before listening keeps
  // the first count_tokens request from waiting for one.
  try {
    await preloadTokenizers(getUpstreamModelIds().map((id) => getCachedCopilotModel(config, id)?.tokenizer))
    log.info(`Tokenizers loaded: ${loadedTokenizers().join(", ")}`)
  } catch (error) {
    // Counting is advisory: a tokenizer that fails here is loaded on first use instead.
    log.error("Tokenizer preload failed; count_tokens loads tokenizers on first use:", error)
  }

  startUsageTotals()
  const server = await startServer(config)
  if (onPrivatePort) {
    config.port = (server.address() as AddressInfo).port
    onPrivatePort(config.port)
  } else {
    await writeRelayPidFile(config)
  }

  log.info(`copilot-relay version: ${appVersion}`)
  // Logged whenever the lookup answers. Waiting for it here would hold back config watching and the
  // shutdown handlers below while the relay already accepts requests.
  void authSession.githubLogin.then((githubLogin) => {
    if (githubLogin) {
      log.info(`GitHub user: ${githubLogin}`)
    } else {
      log.error("GitHub user: unavailable")
    }
  })

  const configWatcher = onPrivatePort ? undefined : watchAppConfig((nextConfig) => {
    const previousApiKey = config.apiKey
    applyRuntimeConfig(nextConfig)
    log.info(
      `Config reloaded: logLevel=${nextConfig.logLevel} thinkEffort=${nextConfig.thinkEffort} upstreamTimeoutSeconds=${nextConfig.upstreamTimeoutSeconds}`,
    )

    // Checked again when a reload sets or changes the key.
    const reloadedConfigWarning = nextConfig.apiKey === previousApiKey ? undefined : exposedConfigWarning(nextConfig)
    if (reloadedConfigWarning) {
      log.error(reloadedConfigWarning)
    }
  })

  // Shorter than stopProcess's 5s SIGTERM timeout, so a clean exit reliably
  // wins that race and `stop` never has to escalate to SIGKILL.
  const shutdownGraceMs = 2_000

  const shutdown = (signal: NodeJS.Signals) => {
    log.info(`Received ${signal}; shutting down copilot-relay`)
    loginLookup.abort()
    server.close((error) => {
      if (error) {
        log.error("Error while shutting down copilot-relay:", error)
        process.exitCode = 1
      }
    })

    // server.close() stops accepting new connections but waits for existing
    // ones to finish. A Claude Code keep-alive socket sitting idle between
    // requests never finishes on its own, so without this the close hangs, the
    // 5s timeout expires, and the process is SIGKILLed - skipping the cleanup
    // in the finally below and severing any in-flight stream anyway.
    //
    // Releasing idle sockets immediately and active ones after a grace period
    // means a request in flight still gets time to drain.
    if (canCloseConnections(server)) {
      server.closeIdleConnections()

      const forceClose = setTimeout(() => {
        log.info("Grace period elapsed; closing remaining connections")
        server.closeAllConnections()
      }, shutdownGraceMs)

      // Must not itself hold the event loop open, or it would delay the exit
      // it exists to accelerate.
      forceClose.unref()
    }
  }

  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)

  const closed = new Promise<void>((resolve, reject) => {
    server.once("close", resolve)
    server.once("error", reject)
  })

  try {
    // A caller can send SIGTERM as soon as it sees readiness, even before the next await.
    log.info(`copilot-relay listening on ${getRelayBaseUrl(config.host, config.port)}`)
    log.info(`copilot base url: ${formatUrlForDisplay(config.copilotBaseUrl)}`)
    await closed
  } finally {
    process.off("SIGINT", shutdown)
    process.off("SIGTERM", shutdown)
    clearInterval(configWatcher)
    await clearRelayPidFile()
    await flushCaptures()
    await stopUsageTotals()
    await flushLogs()
  }
}

export const start = defineCommand({
  meta: {
    name: "start",
    description: "Start the copilot-relay HTTP server.",
  },
  args: {
    background: {
      description: "Run at every login and restart after a crash, instead of in this terminal. copilot-relay stop undoes it.",
      type: "boolean",
    },
  },
  async run({ args }) {
    if (args.background) {
      await startInBackground()
      return
    }

    try {
      const { appConfig, youngGeneration } = await prepareStartup()
      // Asked before anything contacts GitHub or Copilot, so a relay that already runs is named at once.
      const baseUrl = getRelayBaseUrl(appConfig.host, appConfig.port)
      if ((await checkHealth(baseUrl)).version !== undefined) {
        log.error(`A relay already runs on ${baseUrl}. See copilot-relay status, or end it with copilot-relay stop`)
        await flushLogs()
        process.exit(1)
      }

      await startRelay(appConfig, youngGeneration)
    } catch (error) {
      // A background job has no terminal, so the reason a start failed must be in the log.
      log.error("copilot-relay could not start:", error)
      await flushLogs()
      process.exit(1)
    }
  },
})

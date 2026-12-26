// `copilot-relay launch claude`: one Claude Code session through the relay. It passes its settings
// for that session only, and never reads or writes the user's own.
import { fork, spawn } from "node:child_process"
import { constants, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { defineCommand } from "citty"

import { getRelayBaseUrl } from "~/lib/address"
import { readSelectionDocument } from "~/lib/app-config"
import { sessionClaudeSettings } from "~/lib/claude-settings"
import { selectedModels } from "~/lib/client-setup"
import { readProxyConfig, type ProxyConfig } from "~/lib/config"
import { findRelayOnPort } from "~/lib/lifecycle"
import { flushLogs, log, registerLogSecret, setLogLevel } from "~/lib/log"
import { registerSensitiveOrigin } from "~/lib/redact"
import { printableCell } from "~/lib/terminal"
import { checkHealth } from "~/lib/relay-probe"
import { configureUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { findWindowsCommand } from "~/lib/windows-command"
import { readStartFailure } from "./background"
import { readSignedInCatalog } from "./models-select"
import { startRelay } from "./start"

type ClientCommand = NonNullable<Awaited<ReturnType<typeof findWindowsCommand>>>

// In place of a client, this makes the forked child the private relay. It is not `start`, so the
// process scan behind `stop` does not count that child as a main relay.
const privateRelay = "private-relay"

const findClaude = async (): Promise<ClientCommand | undefined> => {
  const searchPath = process.env.PATH ?? ""
  if (process.platform === "win32") {
    return findWindowsCommand("claude", searchPath)
  }

  for (const dir of searchPath.split(path.delimiter)) {
    const file = path.join(dir || ".", "claude")
    if (await fs.access(file, constants.X_OK).then(() => true, () => false)) {
      return { file: path.resolve(file), args: [] }
    }
  }

  return undefined
}

// The process on the port must be a copilot-relay: any program can answer there, and this one is
// given the key. When that cannot be proven, the session gets its own relay.
const findRunningRelay = async (config: ProxyConfig): Promise<string | undefined> => {
  const relay = await findRelayOnPort(config).catch(() => undefined)
  const baseUrl = relay && getRelayBaseUrl(relay.host, relay.port)
  return baseUrl && (await checkHealth(baseUrl)).version !== undefined ? baseUrl : undefined
}

// The private relay's own process. The system closes the IPC channel however the launcher ends,
// SIGKILL included, so the relay cannot outlive it.
const servePrivately = async (): Promise<void> => {
  // Once it serves, startRelay handles SIGTERM: it saves usage totals and captures, then returns.
  const leave = () => {
    if (!process.emit("SIGTERM", "SIGTERM")) {
      void flushLogs().finally(() => process.exit())
    }
  }

  process.once("disconnect", leave)
  if (!process.connected) {
    leave()
  }

  try {
    const { config } = await readSelectionDocument()
    await startRelay({ ...config, host: "127.0.0.1", port: 0 }, undefined, (port) => process.send!(port))
    process.exit()
  } catch (error) {
    log.error("The private relay could not start:", error)
    await flushLogs()
    process.exit(1)
  }
}

const startPrivateRelay = async (): Promise<string> => {
  console.error("Starting a private relay for this session...")
  const since = new Date().toISOString()
  // Detached, so Ctrl+C or a closed terminal reaches Claude Code but not the relay it still uses.
  const relay = fork(process.argv[1]!, ["launch", privateRelay], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] })
  const port = await new Promise<unknown>((resolve) => {
    relay.once("message", resolve)
    relay.once("error", () => resolve(undefined))
    relay.once("exit", () => resolve(undefined))
  })
  if (typeof port !== "number") {
    throw new Error(`The relay did not start. Reason: ${await readStartFailure(since) ?? "see copilot-relay logs --errors"}`)
  }

  return getRelayBaseUrl("127.0.0.1", port)
}

const runClaude = (command: ClientCommand, args: Array<string>, settings: Record<string, unknown>): Promise<number> =>
  new Promise((resolve, reject) => {
    // The terminal also sends Ctrl+C to Claude Code, which decides what it means.
    process.on("SIGINT", () => {})
    for (const signal of ["SIGTERM", "SIGHUP"] as const) {
      process.on(signal, () => claude.kill())
    }

    // The file holds the relay's key. mkdtemp makes a folder only this user can open.
    const dir = mkdtempSync(path.join(os.tmpdir(), "copilot-relay-launch-"))
    process.once("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
    const file = path.join(dir, "settings.json")
    writeFileSync(file, JSON.stringify(settings), { mode: 0o600 })

    const claude = spawn(command.file, [...command.args, "--settings", file, ...args], { stdio: "inherit" })
    claude.once("error", reject)
    claude.once("exit", (code, signal) => resolve(code ?? 128 + os.constants.signals[signal!]))
  })

const launchClaude = async (args: Array<string>): Promise<number> => {
  if (args.some((arg) => /^--settings(?:=|$)/.test(arg))) {
    throw new Error("launch passes the relay to Claude Code with --settings, so a second --settings cannot be used.")
  }

  const command = await findClaude()
  if (!command) {
    throw new Error("Claude Code was not found on PATH. Install it, then run this again.")
  }

  const { config: appConfig } = await readSelectionDocument()
  registerLogSecret(appConfig.apiKey)
  registerSensitiveOrigin(appConfig.copilotBaseUrl)
  setLogLevel(appConfig.logLevel)
  configureUpstreamDispatcher(appConfig.upstreamProxy)
  const config = readProxyConfig(appConfig)
  const catalog = await readSignedInCatalog(config, Boolean(process.stdin.isTTY && process.stderr.isTTY))
  const models = selectedModels({ appConfig, catalog }).filter((model) => !model.messages)
  if (!models.length) {
    throw new Error("Claude Code cannot use any selected model. Choose another with copilot-relay models select.")
  }

  const baseUrl = await findRunningRelay(config) ?? await startPrivateRelay()
  // Claude Code owns the terminal now, and a token refresh in this process would log into it.
  log.level = Number.NEGATIVE_INFINITY
  return runClaude(command, args, sessionClaudeSettings({ baseUrl, apiKey: appConfig.apiKey, models }))
}

export const launch = defineCommand({
  meta: {
    name: "launch",
    description: "Run one Claude Code session through the relay without changing its settings.",
  },
  args: {
    client: {
      type: "positional",
      description: "Client to run: claude. Put its own options after --.",
    },
  },
  async run({ args, rawArgs }) {
    if (args.client === privateRelay && process.send) {
      await servePrivately()
      return
    }

    let exitCode = 1
    try {
      if (args.client !== "claude" || rawArgs.length !== 1) {
        throw new Error("Usage: copilot-relay launch claude [-- <Claude Code options>]")
      }

      const end = process.argv.indexOf("--")
      exitCode = await launchClaude(end === -1 ? [] : process.argv.slice(end + 1))
    } catch (error) {
      console.error(printableCell(error instanceof Error ? error.message : "Could not launch Claude Code."))
    }

    await flushLogs()
    process.exit(exitCode)
  },
})

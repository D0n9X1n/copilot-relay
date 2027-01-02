// File-system layout for config, token cache and logs.
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

// Resolved once, at import time: a test that redirects HOME (and USERPROFILE, which Node reads on
// Windows) must do so before importing this module.
const homeDir = os.homedir()

const appDir = path.join(homeDir, ".copilot-relay")

const configPath = path.join(appDir, "config.yaml")
const copilotTokenPath = path.join(appDir, "copilot_token.json")
const githubTokenPath = path.join(appDir, "github_token")
const logsDir = path.join(appDir, "logs")
const logFileBaseName = "copilot-relay"
const pidPath = path.join(appDir, "copilot-relay.pid")
// The model catalog explicit client setup writes for Codex.
const codexCatalogPath = path.join(appDir, "codex-models.json")
// Daily token and cost totals, written by the running relay; see usage-totals.ts.
const usagePath = path.join(appDir, "usage.json")
// What the status icon shows. The background relay writes it, and the icon ends when it is gone.
const statusIconPath = path.join(appDir, "status-icon.json")

/** The name a running relay shows in ps, Activity Monitor and Task Manager, in place of node. */
export const relayDisplayName = "Copilot Relay"
// The background job runs Node through this file, because Task Manager and the Login Items of macOS
// show a program's file name.
export const backgroundProgramPath = (): string =>
  path.join(appDir, "background", process.platform === "win32" ? `${relayDisplayName}.exe` : relayDisplayName)

/**
 * Local-date stamp used in log file names.
 *
 * Local rather than UTC on purpose: `logRetentionDays` is a human-facing "how
 * many days do I keep" setting, and a UTC stamp would roll the active file over
 * in the middle of the local afternoon for anyone west of Greenwich.
 */
export const formatLogDate = (date: Date): string =>
  [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-")

/**
 * Path of the log file that owns `date`. Resolved per write rather than cached,
 * so a long-running relay rotates at local midnight with no timer to drift.
 */
export const getLogPath = (date: Date = new Date()): string =>
  path.join(logsDir, `${logFileBaseName}.${formatLogDate(date)}.log`)

/**
 * A path under the home directory, as a human view prints it: from ~, so it fits a line. The home
 * is the one every path here was built from.
 */
export const homeRelative = (target: string, home = homeDir): string =>
  home !== "" && (target === home || target.startsWith(home + path.sep)) ? "~" + target.slice(home.length) : target

export const paths = {
  appDir,
  codexCatalogPath,
  configPath,
  copilotTokenPath,
  githubTokenPath,
  logFileBaseName,
  logsDir,
  pidPath,
  statusIconPath,
  usagePath,
}

export async function ensurePaths(): Promise<void> {
  await fs.mkdir(paths.appDir, { recursive: true, mode: 0o700 })

  try {
    await fs.access(paths.githubTokenPath, fs.constants.W_OK)
  } catch {
    await fs.writeFile(paths.githubTokenPath, "")
    // writeFile applies a mode only when it creates the file, and the umask narrows it.
    await fs.chmod(paths.githubTokenPath, 0o600)
  }
}

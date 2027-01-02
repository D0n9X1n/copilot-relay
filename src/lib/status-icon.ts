// The icon in the macOS menu bar and the Windows taskbar. A helper process draws it, because Node
// cannot, and a problem there must not reach a request.
//
// The relay and the helper share one file, status-icon.json. The relay writes what to show. The
// helper ends by itself when the file is gone or names another helper, so nothing ever searches for
// or kills a helper. After a crash the file stays, and the helper shows that the relay is stopped.
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type { AppConfig } from "~/lib/app-config"
import { readFileSnapshot, writeFileSnapshot } from "~/lib/atomic-file"
import { getCopilotUsage, readStoredGitHubToken } from "~/lib/auth"
import { vscodeVersion } from "~/lib/config"
import { isProcessAlive } from "~/lib/lifecycle"
import { log, withoutLogging } from "~/lib/log"
import { paths } from "~/lib/paths"
import { RequestHistory } from "~/lib/request-history"
import { buildIconState, type IconQuota, type IconState } from "~/lib/status-icon-state"
import { formatCount } from "~/lib/terminal"
import { parseCopilotUsage } from "~/lib/usage"

const updateMs = 5_000
// The helper takes a file that did not change for 90 seconds as a relay that hangs.
const heartbeatMs = 30_000
const quotaMs = 15 * 60_000
const quotaTimeoutMs = 30_000
const launchWindowMs = 10 * 60_000
// The first start and three more.
const maxLaunches = 4

const jobNodeFlag = "--job-node="

/** The argument that marks a start by the background job and names the Node its commands run with. */
export const jobNodeArgument = (node: string): string => jobNodeFlag + node

export const readJobNode = (args = process.argv): string | undefined =>
  args.find((arg) => arg.startsWith(jobNodeFlag))?.slice(jobNodeFlag.length)

interface HelperCommand {
  file: string
  args: Array<string>
}

// Beside the source, and beside the build: the build is one folder, so the search goes up.
const helperScript = (name: string): string => {
  let directory = path.dirname(fileURLToPath(import.meta.url))
  while (!existsSync(path.join(directory, "status-icon", name))) {
    const parent = path.dirname(directory)
    if (parent === directory) {
      throw new Error(`Could not find status-icon/${name}`)
    }

    directory = parent
  }

  return path.join(directory, "status-icon", name)
}

/** What draws the icon on this system; undefined where there is none. */
export const helperCommand = (args: Array<string>, platform = process.platform): HelperCommand | undefined => {
  if (platform === "darwin") {
    return { file: "/usr/bin/osascript", args: ["-l", "JavaScript", helperScript("macos.js"), ...args] }
  }

  if (platform === "win32") {
    // conhost --headless gives PowerShell a console without a window.
    return {
      file: "conhost.exe",
      args: ["--headless", "powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", helperScript("windows.ps1"), ...args],
    }
  }

  return undefined
}

const launchHelper = async ({ file, args }: HelperCommand): Promise<number> => {
  if (process.platform === "win32") {
    // Task Scheduler ends every child together with its task, but not a process that Windows starts
    // for us. A path on Windows has no quote, so quoting each argument is enough.
    const commandLine = [file, ...args].map((arg) => /[\s]/.test(arg) ? `"${arg}"` : arg).join(" ")
    const { stdout } = await promisify(execFile)("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:STATUS_ICON_COMMAND }).ProcessId",
    ], { env: { ...process.env, STATUS_ICON_COMMAND: commandLine }, timeout: 30_000, windowsHide: true })
    return Number(stdout.trim())
  }

  // launchd ends the processes in the job's own group together with the job; detached leaves it.
  const child = spawn(file, args, { detached: true, stdio: "ignore" })
  // Without a listener a failed start would end the relay. The missing pid reports it.
  child.once("error", () => {})
  child.unref()
  return child.pid ?? 0
}

/** GitHub's answer for the requests that cost quota, or null when it gives none. */
export const readIconQuota = async (): Promise<IconQuota | null> => {
  const token = await readStoredGitHubToken()
  if (token === undefined) {
    return null
  }

  // The relay's own connection settings stay as they are; the usage command would replace them.
  const body = await withoutLogging(() => getCopilotUsage(token, vscodeVersion, AbortSignal.timeout(quotaTimeoutMs)))
  const quota = parseCopilotUsage(body).quota_snapshots.premium_interactions
  if (quota?.unlimited) {
    return { text: "Unlimited", left: 1 }
  }

  if (!quota || quota.percent_remaining === null) {
    return null
  }

  const percent = `${Math.floor(Math.max(0, quota.percent_remaining))}%`
  return {
    text: quota.remaining === null ? percent : `${formatCount(Math.max(0, quota.remaining))} (${percent})`,
    left: Math.min(1, Math.max(0, quota.percent_remaining / 100)),
  }
}

// A link in place of the file would have its target overwritten, so only the file itself is used.
const openIconFile = async () => {
  const snapshot = await readFileSnapshot(paths.statusIconPath)
  if (snapshot.resolvedPath !== path.join(await fs.realpath(paths.appDir), path.basename(paths.statusIconPath))) {
    throw new Error("status-icon.json is a link")
  }

  return snapshot
}

/**
 * Removes the icon a relay left behind. The file of a relay that still runs stays, so a second start
 * that fails, or a stop that overlaps a new start, cannot take the icon of a healthy relay.
 */
export const removeStatusIcon = async (): Promise<void> => {
  try {
    const { pid } = JSON.parse(await fs.readFile(paths.statusIconPath, "utf8")) as { pid?: unknown }
    if (typeof pid === "number" && pid !== process.pid && isProcessAlive(pid)) {
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return
    }
  }

  await fs.rm(paths.statusIconPath, { force: true })
}

type IconSettings = Pick<AppConfig, "statusIcon" | "statusIconFailurePercent" | "logRetentionDays">

interface StatusIconOptions {
  /** The Node and the script that the window's buttons run. */
  node: string
  entry: string
  settings: IconSettings
  selected: () => readonly string[]
  nameOf: (id: string) => string | undefined
  launch?: (command: HelperCommand) => Promise<number>
  readQuota?: () => Promise<IconQuota | null>
}

export class StatusIcon {
  private readonly history = new RequestHistory()
  private settings: IconSettings
  private id = randomUUID()
  private helperPid: number | undefined
  private launches: Array<number> = []
  private gaveUp = false
  private reportedError = false
  // When the file was last written; 0 before the first write and while the icon is off.
  private writtenAt = 0
  private quota: IconQuota | null = null
  private quotaAskedAt = -Infinity
  private timer: NodeJS.Timeout | undefined
  private current: Promise<void> = Promise.resolve()
  private updating = false

  private readonly options: StatusIconOptions
  // True when a setting or the quota changed, so the next round writes even without new requests.
  private changed = true

  constructor(options: StatusIconOptions) {
    this.options = options
    this.settings = options.settings
  }

  start(): void {
    this.timer = setInterval(() => void this.update(), updateMs)
    this.timer.unref()
    void this.update()
  }

  configure(settings: IconSettings): void {
    this.settings = settings
    this.changed = true
  }

  /** Ends the updates. The file stays, so the icon shows that the relay stopped until it is back. */
  async stop(): Promise<void> {
    clearInterval(this.timer)
    await this.current
  }

  /** One round, unless the last one still runs. An error is logged once and never thrown. */
  update(now = new Date()): Promise<void> {
    if (!this.updating) {
      this.updating = true
      this.current = this.refresh(now)
        .catch((error: unknown) => {
          if (!this.reportedError) {
            this.reportedError = true
            log.error("The status icon could not be updated; the relay is not affected:", error)
          }
        })
        .finally(() => {
          this.updating = false
        })
    }

    return this.current
  }

  private async refresh(now: Date): Promise<void> {
    if (!this.settings.statusIcon) {
      if (this.writtenAt > 0) {
        await removeStatusIcon()
        // A new id, because the old helper may still run when the icon is turned on again.
        this.id = randomUUID()
        this.writtenAt = 0
        this.helperPid = undefined
        this.launches = []
        this.gaveUp = false
        this.changed = true
      }

      return
    }

    this.askQuota(now.getTime())
    const grew = await this.history.update(now)
    // Between requests the numbers only age, which a write every half minute covers.
    const isFresh = now.getTime() - this.writtenAt < heartbeatMs && existsSync(paths.statusIconPath)
    if (grew || this.changed || !isFresh) {
      this.changed = false
      await this.write(buildIconState({
        now,
        summarize: (since, until) => this.history.summarize(since, until),
        selected: this.options.selected(),
        nameOf: this.options.nameOf,
        failurePercent: this.settings.statusIconFailurePercent,
        logRetentionDays: this.settings.logRetentionDays,
        quota: this.quota,
      }), now.getTime())
    }

    // After the write, because the helper reads the file as soon as it starts.
    await this.keepHelper(now.getTime())
  }

  // Not awaited: a slow answer from GitHub must not hold back the numbers.
  private askQuota(now: number): void {
    if (now - this.quotaAskedAt < quotaMs) {
      return
    }

    this.quotaAskedAt = now
    void (this.options.readQuota ?? readIconQuota)().then((quota) => {
      this.quota = quota
      this.changed = true
    }, () => {
      // The last known amount stays. GitHub can be unreachable while the relay works.
    })
  }

  private async write(state: IconState, now: number): Promise<void> {
    const content = JSON.stringify({ id: this.id, pid: process.pid, updatedAt: now, ...state })
    await writeFileSnapshot(await openIconFile(), content + "\n", { ownerOnly: true })
    this.writtenAt = now
  }

  private async keepHelper(now: number): Promise<void> {
    if (this.gaveUp || (this.helperPid !== undefined && isProcessAlive(this.helperPid))) {
      return
    }

    this.launches = this.launches.filter((time) => now - time < launchWindowMs)
    if (this.launches.length >= maxLaunches) {
      this.gaveUp = true
      log.error("The status icon keeps closing, so it stays off until the relay restarts. The relay is not affected. statusIcon: false turns it off.")
      return
    }

    const command = helperCommand([paths.statusIconPath, this.id, this.options.node, this.options.entry])
    if (command !== undefined) {
      this.launches.push(now)
      const pid = await (this.options.launch ?? launchHelper)(command)
      this.helperPid = Number.isInteger(pid) && pid > 0 ? pid : undefined
    }
  }
}

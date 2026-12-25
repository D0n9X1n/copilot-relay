// The per-user job that keeps the relay running: a LaunchAgent on macOS, a systemd user unit on
// Linux, a scheduled task on Windows. The operating system starts it at login and starts it again
// after a crash; the relay itself supervises nothing.
//
// The job runs plain `copilot-relay start`, so `stop` finds that process like any other relay.
// Nothing here restarts a relay for answering slowly: a restart cuts every answer in progress.
import { execFile } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

export const jobName = "copilot-relay-background"

/** What the operating system says about the job; undefined when there is none. */
export interface JobState {
  running: boolean
  /**
   * How the last run ended, such as "exit 1" or "signal 9"; absent when it has not ended, and on
   * Windows, where Task Scheduler sees only conhost's own exit.
   */
  lastExit?: string
}

/** A job that cannot be written, loaded or removed. The message is for the user and is complete. */
export class BackgroundJobError extends Error {}

export interface JobCommand {
  node: string
  /** The installed `copilot-relay` script. */
  entry: string
}

interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

const run = async (file: string, args: Array<string>): Promise<CommandResult> => {
  try {
    const { stdout, stderr } = await promisify(execFile)(file, args, { timeout: 30_000, windowsHide: true })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const { code, stdout = "", stderr = "" } = error as { code?: unknown; stdout?: string; stderr?: string }
    // A command that could not be started has a code such as ENOENT and no output.
    return { code: typeof code === "number" ? code : -1, stdout, stderr: stderr || String(code ?? "") }
  }
}

const must = async (what: string, file: string, args: Array<string>): Promise<void> => {
  const { code, stderr } = await run(file, args)
  if (code !== 0) {
    const verb = args.find((arg) => !arg.startsWith("--"))
    throw new BackgroundJobError(`Could not ${what}: ${file} ${verb} failed (${stderr.trim().split("\n")[0] || `exit ${code}`}).`)
  }
}

const home = (...parts: Array<string>): string => path.join(os.homedir(), ...parts)

const xml = (text: string): string =>
  text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`)

// The Node that runs this process, by a path that stays valid after an upgrade when PATH has one:
// a package manager's node is a link, and its target's folder carries a version number.
const stableNode = (): string => {
  const name = path.basename(process.execPath)
  const real = realpathSync(process.execPath)
  const linked = (process.env.PATH ?? "").split(path.delimiter)
    // fnm puts a folder on PATH that lives only as long as the shell.
    .filter((directory) => path.isAbsolute(directory) && !directory.includes("fnm_multishells"))
    .map((directory) => path.join(directory, name))
    .find((candidate) => existsSync(candidate) && realpathSync(candidate) === real)
  return linked ?? process.execPath
}

/** The command the job runs. Only a global install stays in place for a job to run later. */
export const readJobCommand = (script = process.argv[1] ?? ""): JobCommand => {
  if (script.endsWith(".ts") || script.split(path.sep).includes("_npx")) {
    throw new BackgroundJobError("The background job needs an installed copilot-relay: npm install -g copilot-relay")
  }

  return { node: stableNode(), entry: script.includes("fnm_multishells") ? realpathSync(script) : script }
}

const decodeWaitStatus = (status: number): string =>
  (status & 0x7F) === 0 ? `exit ${status >> 8}` : `signal ${status & 0x7F}`

interface Platform {
  /** The file that defines the job; a scheduled task has none. */
  file?: () => string
  content: (command: JobCommand) => string
  load: (content: string) => Promise<void>
  /** Stops the job's process and forgets the job until it is loaded again. */
  unload: () => Promise<void>
  read: () => Promise<JobState | undefined>
  /** Other jobs that mention copilot-relay. The user wrote them, so they are named, never changed. */
  others: () => Promise<Array<string>>
}

const filesMentioningRelay = async (directory: string, extension: string): Promise<Array<string>> => {
  const names = await fs.readdir(directory).catch(() => [])
  const found = await Promise.all(names
    .filter((name) => name.endsWith(extension) && !name.startsWith(jobName))
    .map(async (name) => {
      const file = path.join(directory, name)
      return (await fs.readFile(file, "utf8").catch(() => "")).includes("copilot-relay") ? [file] : []
    }))
  return found.flat()
}

const launchd: Platform = {
  file: () => home("Library", "LaunchAgents", `${jobName}.plist`),
  // SuccessfulExit is the only KeepAlive condition, because launchd restarts when any one holds. At
  // the default process type macOS slows the relay down on a busy machine. Output goes nowhere:
  // launchd never rotates it, and the relay keeps its own log.
  content: ({ node, entry }) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${jobName}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(node)}</string><string>${xml(entry)}</string><string>start</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`,
  async load() {
    const domain = `gui/${process.getuid!()}`
    // Clears a "disabled" mark left by launchctl or System Settings; harmless without one.
    await run("launchctl", ["enable", `${domain}/${jobName}`])
    await must("start the background job", "launchctl", ["bootstrap", domain, launchd.file!()])
  },
  async unload() {
    await run("launchctl", ["bootout", `gui/${process.getuid!()}/${jobName}`])
  },
  async read() {
    const { code, stdout } = await run("launchctl", ["list", jobName])
    if (code !== 0 || !stdout.includes(jobName)) {
      return undefined
    }

    const status = /"LastExitStatus" = (\d+);/.exec(stdout)?.[1]
    const running = /"PID" = \d+;/.test(stdout)
    // A first run that has not ended also reports 0.
    return { running, ...(status !== undefined && !(running && status === "0") && { lastExit: decodeWaitStatus(Number(status)) }) }
  },
  others: () => filesMentioningRelay(home("Library", "LaunchAgents"), ".plist"),
}

const unitDirectory = (): string =>
  path.join(process.env.XDG_CONFIG_HOME || home(".config"), "systemd", "user")

// In a unit file % starts a specifier, $ a variable, and a quoted word uses C escapes.
const unitWord = (text: string): string =>
  `"${text.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$")}"`

const systemctl = (...args: Array<string>): [string, Array<string>] => ["systemctl", ["--user", ...args]]

const systemd: Platform = {
  file: () => path.join(unitDirectory(), `${jobName}.service`),
  content: ({ node, entry }) => `[Unit]
Description=copilot-relay
StartLimitIntervalSec=0

[Service]
ExecStart=${unitWord(node)} ${unitWord(entry)} start
Restart=on-failure
RestartSec=60

[Install]
WantedBy=default.target
`,
  async load() {
    await must("start the background job", ...systemctl("daemon-reload"))
    await must("start the background job", ...systemctl("enable", "--now", jobName))
  },
  async unload() {
    await run(...systemctl("disable", "--now", jobName))
  },
  async read() {
    const { stdout } = await run(...systemctl("show", jobName, "-p", "LoadState,ActiveState,UnitFileState,ExecMainCode,ExecMainStatus,NRestarts"))
    const value = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(stdout)?.[1] ?? ""
    if (value("LoadState") !== "loaded" || (value("UnitFileState") !== "enabled" && value("ActiveState") === "inactive")) {
      return undefined
    }

    // ExecMainCode is the kind of ending: 1 is an exit, 2 and 3 are signals, 0 is still running.
    const kind = value("ExecMainCode")
    const lastExit = kind === "0" ? undefined : `${kind === "1" ? "exit" : "signal"} ${value("ExecMainStatus")}`
    return { running: value("ActiveState") === "active", ...(lastExit !== undefined && { lastExit }) }
  },
  others: () => filesMentioningRelay(unitDirectory(), ".service"),
}

const powershell = (script: string): Promise<CommandResult> =>
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script])

const taskScheduler: Platform = {
  // One trigger does both jobs: every minute while the user is signed in it starts the relay unless
  // it runs. A logon trigger would add nothing but a possible need for administrator rights.
  // By default a task ends after 72 hours and on battery. conhost --headless gives Node a console
  // without a window; closing a visible one would end the relay.
  content: ({ node, entry }) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><TimeTrigger>
    <Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
    <StartBoundary>2020-01-01T00:00:00</StartBoundary>
  </TimeTrigger></Triggers>
  <Principals><Principal id="Author">
    <UserId>${xml(`${process.env.USERDOMAIN ?? os.hostname()}\\${os.userInfo().username}`)}</UserId>
    <LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>conhost.exe</Command>
    <Arguments>${xml(`--headless "${node}" "${entry}" start`)}</Arguments>
  </Exec></Actions>
</Task>
`,
  async load(content) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-task-"))
    try {
      const file = path.join(directory, "task.xml")
      await fs.writeFile(file, `\uFEFF${content}`, "utf16le")
      await must("create the background job", "schtasks.exe", ["/Create", "/TN", jobName, "/XML", file, "/F"])
      await must("start the background job", "schtasks.exe", ["/Run", "/TN", jobName])
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  },
  async unload() {
    await run("schtasks.exe", ["/End", "/TN", jobName])
    await run("schtasks.exe", ["/Delete", "/TN", jobName, "/F"])
  },
  async read() {
    const { stdout } = await powershell(`Get-ScheduledTask -TaskName '${jobName}' -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.State }`)
    const state = stdout.trim()
    // Task state 4 is Running.
    return /^\d+$/.test(state) ? { running: state === "4" } : undefined
  },
  async others() {
    const { stdout } = await powershell(`Get-ScheduledTask | Where-Object { $_.TaskName -ne '${jobName}' -and ($_.Actions | Where-Object { "$($_.Execute) $($_.Arguments)" -like '*copilot-relay*' }) } | ForEach-Object { $_.TaskPath + $_.TaskName }`)
    return stdout.split(/\r?\n/).filter((line) => line.trim() !== "")
  },
}

const platform = (): Platform => {
  if (process.platform === "darwin") {
    return launchd
  }

  return process.platform === "win32" ? taskScheduler : systemd
}

export const readBackgroundJob = (): Promise<JobState | undefined> => platform().read()

export const findOtherJobs = (): Promise<Array<string>> => platform().others()

/**
 * Writes and starts the job. An unchanged file is not written: macOS tells the user of each write.
 * A job that does not start leaves no file, or the system would try it at the next login.
 */
export const loadBackgroundJob = async (command: JobCommand): Promise<void> => {
  const { content, file, load } = platform()
  const text = content(command)
  if (file !== undefined && await fs.readFile(file(), "utf8").catch(() => undefined) !== text) {
    await fs.mkdir(path.dirname(file()), { recursive: true })
    await fs.writeFile(file(), text)
  }

  try {
    await load(text)
  } catch (error) {
    await unloadBackgroundJob(true)
    throw error
  }
}

/**
 * Stops the job and waits until the system has let go of it; loading it again before that fails.
 * Resolves false when there was none. `forget` also deletes its file.
 */
export const unloadBackgroundJob = async (forget: boolean): Promise<boolean> => {
  const { file, read, unload } = platform()
  const existed = await read() !== undefined || (file !== undefined && existsSync(file()))
  if (!existed) {
    return false
  }

  await unload()
  for (let waited = 0; await read() !== undefined; waited += 250) {
    if (waited >= 30_000) {
      throw new BackgroundJobError(`The background job ${jobName} did not stop.`)
    }

    await sleep(250)
  }

  if (forget && file !== undefined) {
    await fs.rm(file(), { force: true })
  }

  return true
}

/** The path the installed job runs when it no longer exists, for example after a Node upgrade. */
export const findMissingJobPath = async (): Promise<string | undefined> => {
  const { file, content } = platform()
  const text = file === undefined ? undefined : await fs.readFile(file(), "utf8").catch(() => undefined)
  if (text === undefined || text === content(readJobCommand())) {
    return undefined
  }

  const paths = [...text.matchAll(/<string>(\/[^<]+)<\/string>|"(\/(?:[^"\\]|\\.)+)"/g)].map((match) => match[1] ?? match[2]!)
  return paths.find((candidate) => !existsSync(candidate))
}

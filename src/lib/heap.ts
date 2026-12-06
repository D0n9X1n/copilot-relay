// Sizes V8's young generation for the relay process.
//
// The young generation (two semi-spaces) is where new objects live until a scavenge. Node sizes it
// from the machine's memory, up to 64 MiB per semi-space on a large machine, and the relay rarely
// needs that much: on 4 MB requests a 4 MiB semi-space limit cut peak RSS by about a fifth and
// settled RSS by about a quarter, for a few milliseconds of extra scavenging per request. V8 reads
// the limit only when the process starts, so the relay relaunches itself once with
// --max-semi-space-size.
//
// The flag travels in NODE_OPTIONS, not argv. `stop` recognizes a relay by its argv shape
// (`node [--import tsx] <entry> start`), and an extra Node switch there would hide it from that
// scan. process.execve replaces the process image and argv[0] is passed through unchanged, so
// the pid, the command line `ps` shows, stdio and any service manager's supervision stay the same.

import { log } from "~/lib/log"

const semiSpaceFlag = "--max-semi-space-size"

// Set on the relaunch. Its presence alone stops a second relaunch, whatever a preload did to
// NODE_OPTIONS, and its value tells the relaunched process the limit it was given.
const relaunchMarker = "COPILOT_RELAY_YOUNG_GENERATION_MIB"

// V8 accepts dashes or underscores in a flag name, and on the command line one leading dash as
// well as two; NODE_OPTIONS accepts only two. A token is the flag alone or flag=value.
const commandLineToken = /^--?max[-_]semi[-_]space[-_]size(?:=|$)/
const nodeOptionsToken = /^--max[-_]semi[-_]space[-_]size(?:=|$)/

// Node 26.1 made a failed execve throw. Before it, the failure aborts the process, which no
// caller can recover from.
const execveThrowsSince: [number, number] = [26, 1]

export type YoungGenerationPlan =
  | { kind: "relaunch"; nodeOptions: string }
  | { kind: "disabled" }
  | { kind: "already-set" }
  | { kind: "unsupported"; reason: string }

export type YoungGenerationOutcome =
  | YoungGenerationPlan
  | { kind: "applied" }
  | { kind: "deferred" }
  | { kind: "failed"; reason: string }

type Execve = (file: string, args: Array<string>, env: NodeJS.ProcessEnv) => void

export interface ProcessSurface {
  env: NodeJS.ProcessEnv
  execArgv: Array<string>
  argv: Array<string>
  argv0: string
  execPath: string
  platform: NodeJS.Platform
  nodeVersion: string
  execve: Execve | undefined
  /** True when a parent forked this process with an IPC channel, which execve would close. */
  hasIpcChannel: boolean
}

// Node splits NODE_OPTIONS on spaces only, outside double quotes; a tab stays inside its token.
// Quotes group characters and are removed, and a backslash escapes the next character in them.
const nodeOptionTokens = (value: string): Array<string> =>
  [...value.matchAll(/(?:[^ "]+|"(?:[^"\\]|\\[\s\S])*")+/g)].map((match) =>
    match[0].replace(/"((?:[^"\\]|\\[\s\S])*)"/g, (_quoted, inner: string) => inner.replace(/\\([\s\S])/g, "$1")))

const hasSemiSpaceFlag = (env: NodeJS.ProcessEnv, execArgv: ReadonlyArray<string>): boolean =>
  execArgv.some((arg) => commandLineToken.test(arg))
  || nodeOptionTokens(env.NODE_OPTIONS ?? "").some((token) => nodeOptionsToken.test(token))

const isAtLeast = (version: string, [major, minor]: [number, number]): boolean => {
  const [actualMajor = 0, actualMinor = 0] = version.replace(/^v/, "").split(".").map(Number)

  return actualMajor > major || (actualMajor === major && actualMinor >= minor)
}

// Why the relay cannot replace itself here, or undefined when it can.
const relaunchBlocker = (surface: Omit<ProcessSurface, "env" | "execArgv" | "argv" | "argv0" | "execPath">): string | undefined => {
  if (surface.platform === "win32") {
    return "not supported on Windows"
  }

  if (surface.execve === undefined || !isAtLeast(surface.nodeVersion, execveThrowsSince)) {
    return `needs Node ${execveThrowsSince.join(".")} or later`
  }

  if (surface.hasIpcChannel) {
    return "forked with IPC"
  }

  return undefined
}

/**
 * Decides whether to relaunch. A limit the user already gave Node, on the command line or in
 * NODE_OPTIONS, wins over the config. Where the relay cannot replace itself safely it keeps
 * Node's own sizing rather than supervising a child process.
 */
export const youngGenerationRelaunch = (mib: number, surface: ProcessSurface): YoungGenerationPlan => {
  if (mib === 0) {
    return { kind: "disabled" }
  }

  if (hasSemiSpaceFlag(surface.env, surface.execArgv)) {
    return { kind: "already-set" }
  }

  const blocker = relaunchBlocker(surface)

  if (blocker !== undefined) {
    return { kind: "unsupported", reason: blocker }
  }

  // Appended after one space, never trimmed: a trailing tab belongs to the last option's value.
  const existing = surface.env.NODE_OPTIONS ?? ""
  const flag = `${semiSpaceFlag}=${mib}`

  return { kind: "relaunch", nodeOptions: existing.trim() ? `${existing} ${flag}` : flag }
}

const currentProcess = (): ProcessSurface => {
  const execve = (process as { execve?: Execve }).execve

  return {
    env: process.env,
    execArgv: process.execArgv,
    argv: process.argv,
    argv0: process.argv0,
    execPath: process.execPath,
    platform: process.platform,
    nodeVersion: process.version,
    execve: typeof execve === "function" ? execve.bind(process) : undefined,
    hasIpcChannel: process.channel !== undefined,
  }
}

/**
 * Relaunches the process with the semi-space limit set, when a relaunch is due. Call it once per
 * command, before startup opens, prints or stops anything: execve keeps only stdio, runs no exit
 * handlers and can drop output still queued for a pipe. A real execve does not return; when it
 * throws, the relay carries on with Node's own sizing. `deferred` skips a due relaunch, for a start
 * that has already printed something the user must see; the next start applies it.
 */
export const applyYoungGeneration = (
  mib: number,
  options: { defer?: boolean } = {},
  surface: ProcessSurface = currentProcess(),
): YoungGenerationOutcome => {
  const marker = surface.env[relaunchMarker]

  if (marker !== undefined) {
    return marker === String(mib) && hasSemiSpaceFlag(surface.env, surface.execArgv) ? { kind: "applied" } : { kind: "already-set" }
  }

  const plan = youngGenerationRelaunch(mib, surface)

  if (plan.kind !== "relaunch" || surface.execve === undefined) {
    return plan
  }

  if (options.defer === true) {
    return { kind: "deferred" }
  }

  try {
    surface.execve(
      surface.execPath,
      [surface.argv0, ...surface.execArgv, ...surface.argv.slice(1)],
      { ...surface.env, NODE_OPTIONS: plan.nodeOptions, [relaunchMarker]: String(mib) },
    )
  } catch (error) {
    // The code alone names the cause: the message can hold an executable path of any length.
    const code = (error as NodeJS.ErrnoException).code

    return { kind: "failed", reason: typeof code === "string" ? code.slice(0, 40) : "unknown" }
  }

  return plan
}

/**
 * Logs an outcome of applyYoungGeneration once. A failed relaunch logs at error level, with its
 * error code, so it shows at any logLevel.
 */
export const reportYoungGeneration = (outcome: YoungGenerationOutcome, mib: number): void => {
  if (outcome.kind === "failed") {
    log.error(describeYoungGeneration(outcome, mib))
    log.error(`Relaunch error code: ${outcome.reason}`)
    return
  }

  log.info(describeYoungGeneration(outcome, mib))
}

/** The startup log line for an outcome of applyYoungGeneration. */
export const describeYoungGeneration = (outcome: YoungGenerationOutcome, mib: number): string => {
  switch (outcome.kind) {
    case "applied": {
      return `Young generation: ${mib} MiB semi-space limit`
    }

    case "disabled": {
      return "Young generation: no semi-space limit (youngGenerationMiB: 0)"
    }

    case "already-set": {
      return "Young generation: limit set by NODE_OPTIONS or the command line"
    }

    case "unsupported": {
      return `Young generation: Node default (relaunch ${outcome.reason})`
    }

    case "deferred": {
      return "Young generation: Node default; next start applies the limit"
    }

    case "failed": {
      return "Young generation: Node default (relaunch failed)"
    }

    case "relaunch": {
      return `Young generation: relaunching with a ${mib} MiB semi-space limit`
    }
  }
}

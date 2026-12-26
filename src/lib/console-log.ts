// Prints log entries to the console: "[info] text" without color, or an icon and color in a terminal.
import fs from "node:fs"
import os from "node:os"
import tty from "node:tty"
import timers from "node:timers"
import { stripVTControlCharacters } from "node:util"

import { displayWidth } from "./display-width"

export type LogMethod = "error" | "info" | "debug"

export const logLevels: Record<LogMethod, number> = { error: 0, info: 3, debug: 4 }

// Read through `env`, because the build replaces a literal process.env.NODE_ENV.
const { argv, env, platform } = process
const isSet = (value: string | undefined): boolean => value !== undefined && value !== "" && value !== "false"
const underTest = env.NODE_ENV === "test" || isSet(env.TEST)
const fancy = !underTest && !isSet(env.CI)

/** The most detailed level the console prints until setLogLevel sets one. */
export const defaultConsoleLevel = (): number => {
  if (env.CONSOLA_LEVEL) {
    return Number.parseInt(env.CONSOLA_LEVEL)
  }

  if (isSet(env.DEBUG)) {
    return logLevels.debug
  }

  return underTest ? logLevels.error : logLevels.info
}

/** A command whose stdout is data sets stderrOnly, so that its log entries stay out of it. */
export const consoleTarget = { stderrOnly: false }

/** Where info entries go. */
export const infoStream = (): NodeJS.WriteStream => consoleTarget.stderrOnly ? process.stderr : process.stdout

/**
 * Whether what is written to an open file is thrown away, as the output of the background job is on
 * macOS. Formatting and writing each entry there would only cost time. Windows gives its null device
 * no number to compare.
 */
export const isDiscarded = (descriptor: number): boolean => {
  try {
    const target = fs.fstatSync(descriptor)
    return platform !== "win32" && target.isCharacterDevice() && target.rdev === fs.statSync(os.devNull).rdev
  } catch {
    // A closed stream: the console copes with it.
    return false
  }
}

const discarded = { stdout: isDiscarded(1), stderr: isDiscarded(2) }

const colored = env.NO_COLOR === undefined && !argv.includes("--no-color") && (
  env.FORCE_COLOR !== undefined
  || argv.includes("--color")
  || env.TERM !== "dumb" && (platform === "win32" || tty.isatty(1) && isSet(env.TERM))
)

// Style codes are SGR numbers. Text that ends the same kind of style inside takes this one up again.
const style = (open: number, close: number) => (text: string): string =>
  colored && text ? `\x1b[${open}m${text.replaceAll(`\x1b[${close}m`, `\x1b[${open}m`)}\x1b[${close}m` : text
const underline = style(4, 24)
const black = style(30, 39)
const cyan = style(36, 39)
const gray = style(90, 39)
const redBackground = style(41, 49)

// The Linux console and older Windows consoles lack the symbols.
const unicode = platform === "win32"
  ? isSet(env.WT_SESSION) || env.TERM_PROGRAM === "vscode" || env.TERM === "xterm-256color" || env.TERM === "alacritty"
  : env.TERM !== "linux"
const labels: Record<LogMethod, string> = {
  error: redBackground(black(" ERROR ")),
  info: cyan(unicode ? "\u2139" : "i"),
  debug: gray(unicode ? "\u2699" : "D"),
}

// Many terminals draw the symbols two columns wide, so that much is kept free for them.
const labelColumns: Record<LogMethod, number> = { error: 7, info: unicode ? 2 : 1, debug: unicode ? 2 : 1 }

// Markdown code and emphasis, as in "Run `copilot-relay auth`".
const markdown = (text: string): string => text
  .replace(/`([^`]+)`/g, (_match, code: string) => cyan(code))
  .replace(/\s+_([^_]+)_\s+/g, (_match, words: string) => ` ${underline(words)} `)

const columnsOf = (text: string): number =>
  displayWidth(stripVTControlCharacters(text).replace(/\p{Cc}/gu, ""))

const formatEntry = (method: LogMethod, text: string, now: Date, columns: number): string => {
  if (!fancy) {
    return text ? `[${method}] ${text}` : `[${method}]`
  }

  const message = markdown(text)
  let line = message ? `${labels[method]} ${message}` : labels[method]

  // A terminal shows the time too: at the right edge, or in front when it does not fit there.
  if (columns > 0) {
    const time = now.toLocaleTimeString()
    const used = labelColumns[method] + (message ? 1 + columnsOf(message) : 0)
    const space = columns - used - columnsOf(time) - 2
    line = space > 0 && columns >= 80 ? line + " ".repeat(space) + gray(time) : `${gray(`[${gray(time)}]`)} ${line}`
  }

  return method === "error" ? `\n${line}\n` : line
}

const print = (method: LogMethod, text: string, now: Date): void => {
  const line = formatEntry(method, text, now, infoStream().columns || 0)

  // Through the console, which ignores a closed pipe; writing to the stream would end the process.
  if (method === "error" || consoleTarget.stderrOnly) {
    console.error(line)
  } else {
    console.log(line)
  }
}

// The same entry again within a second is printed up to five more times. After that it is only
// counted, and printed with the count once a second passes without it or another entry comes.
const repeatWindowMs = 1000
const repeatsPrinted = 5
let last: { method: LogMethod; text: string; printedAt: Date } | undefined
let lastLoggedAt = 0
let repeats = 0
let repeatTimer: ReturnType<typeof timers.setTimeout> | undefined

const printHiddenRepeats = (): void => {
  const hidden = repeats - repeatsPrinted
  repeats = 0
  if (last && hidden > 0) {
    print(last.method, hidden > 1 ? `${last.text} (repeated ${hidden} times)` : last.text, last.printedAt)
  }
}

export const printToConsole = (method: LogMethod, text: string): void => {
  const toStderr = method === "error" || consoleTarget.stderrOnly
  if (toStderr ? discarded.stderr : discarded.stdout) {
    return
  }

  const now = new Date()
  const repeated = last?.method === method && last.text === text && now.getTime() - lastLoggedAt < repeatWindowMs
  lastLoggedAt = now.getTime()
  timers.clearTimeout(repeatTimer)
  if (repeated) {
    repeats++
    if (repeats > repeatsPrinted) {
      repeatTimer = timers.setTimeout(printHiddenRepeats, repeatWindowMs)
      return
    }
  } else {
    printHiddenRepeats()
  }

  last = { method, text, printedAt: now }
  print(method, text, now)
}

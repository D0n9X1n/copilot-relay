// Runs a citty command, and prints --help: citty's usage text, wrapped so every line fits a standard
// terminal. citty's own runMain and showUsage print through consola, which the build leaves out.
import { renderUsage, runCommand, type ArgsDef, type CommandDef } from "citty"
import { stripVTControlCharacters } from "node:util"

import { log } from "./log"
import { boldText, colorEnabled, displayWidth, italicText } from "./terminal"

const helpWidth = 80

// citty wraps names in backticks, which consola prints as color or drops, and colors a few itself,
// so width is measured without either.
const visibleWidth = (text: string): number =>
  displayWidth(stripVTControlCharacters(text).replaceAll("`", ""))

interface WrapToken {
  text: string
  spaceBefore: boolean
}

// Greedy word wrap: each continuation line starts with indent, and a word longer than the line
// stays whole rather than being split.
const wrapTokens = (prefix: string, tokens: WrapToken[], indent: string, width: number): string[] => {
  const lines: string[] = []
  let current = prefix
  let empty = true

  for (const token of tokens) {
    const separator = !empty && token.spaceBefore ? " " : ""
    const candidate = current + separator + token.text

    if (!empty && visibleWidth(candidate) > width) {
      lines.push(current)
      current = indent + token.text
    } else {
      current = candidate
    }

    empty = false
  }

  lines.push(current)

  return lines
}

const wrapWords = (prefix: string, words: string[], indent: string, width: number): string[] =>
  wrapTokens(
    prefix,
    words.map((text) => ({ text, spaceBefore: true })),
    indent,
    width,
  )

// Usage lines list subcommands separated by `|` with no spaces, so wrapping may break after `|`.
const usageTokens = (words: string[]): WrapToken[] =>
  words.flatMap((word) => {
    const parts = word.split(/(?<=\|)/).filter((part) => part !== "")
    return parts.map((text, index) => ({ text, spaceBefore: index === 0 }))
  })

// A table row is a name, a gap of two or more spaces, then its description. A long description
// wraps under its own column; any other long line wraps under its own indent.
const wrapLine = (line: string, width: number): string[] => {
  if (visibleWidth(line) <= width) {
    return [line]
  }

  const row = /^(\s*\S.*?)( {2,})(?=\S)/.exec(line)

  if (row !== null) {
    const prefix = row[0]
    return wrapWords(prefix, line.slice(prefix.length).split(/ +/), " ".repeat(visibleWidth(prefix)), width)
  }

  // A usage line continues under its first word, so the command it names stands out. citty colors
  // USAGE when color is on, so the word is found without the escapes around it.
  const indent = /^\s*/.exec(line)?.[0] ?? ""
  const usage = stripVTControlCharacters(line).trimStart().startsWith("USAGE ")
  const hanging = usage ? indent + " ".repeat("USAGE ".length) : indent
  const words = line.trim().split(/ +/)

  return usage ? wrapTokens(indent, usageTokens(words), hanging, width) : wrapWords(indent, words, hanging, width)
}

// Spaces at the end of a line, including those before a closing color span or backtick, as citty
// leaves after a usage line's last argument; consola prints a backtick span as plain or cyan text.
const trailingSpaces = /\s+((?:\u001b\[[0-9;]*m|`)*)$/

/** Help text with trailing spaces removed and every line wrapped to width columns. */
export const wrapHelp = (text: string, width = helpWidth): string =>
  text.split("\n").flatMap((line) => wrapLine(line.replace(trailingSpaces, "$1"), width)).join("\n")

// citty's backtick spans, which consola's fancy reporter turns into color and its basic reporter
// prints as is. Help is written without them, so it reads the same in a terminal, a pipe and CI.
const backtickSpan = /`([^`\n]*)`/g

// citty marks the command, option or argument with backticks. Use that metadata rather than
// highlighting a matching word in its description. Lay out plain text before adding any SGR.
const helpLine = (source: string, color: boolean): string[] => {
  const lines = wrapHelp(source.replace(backtickSpan, "$1")).split("\n")
  if (!color) {
    return lines
  }

  if (/^(USAGE |ARGUMENTS$|OPTIONS$|COMMANDS$)/.test(source)) {
    return lines.map((line) => boldText(line, color))
  }

  const name = /`([^`]+)`/.exec(source)
  if (name) {
    const hint = source.startsWith("Use `")
    const at = lines[0].indexOf(name[1])
    if (at !== -1) {
      const before = lines[0].slice(0, at)
      const after = lines[0].slice(at + name[1].length)
      lines[0] = italicText(before, hint) + boldText(name[1], color) + italicText(after, hint)
    }
  }

  return lines
}

/**
 * citty's showUsage, wrapped and written straight to stdout rather than through consola, whose basic
 * reporter, used in CI and some pipes, would add a "[log]" prefix to the first line.
 */
const showHelp = async <T extends ArgsDef = ArgsDef>(command: CommandDef<T>, parent?: CommandDef<T>): Promise<void> => {
  try {
    const usage = await renderUsage(command, parent)
    const color = colorEnabled()
    const lines = stripVTControlCharacters(usage).split("\n").flatMap((line) => helpLine(line, color))
    process.stdout.write(`${lines.join("\n")}\n\n`)
  } catch (error) {
    log.error(error)
  }
}

// The subcommand that --help asks about, with its parent for the usage line. src/main.ts gives each
// one as a function that loads it.
const findCommand = async <T extends ArgsDef>(command: CommandDef<T>, rawArgs: string[], parent?: CommandDef<T>): Promise<[CommandDef<T>, CommandDef<T>?]> => {
  const at = rawArgs.findIndex((arg) => !arg.startsWith("-"))
  const load = (command.subCommands as Record<string, () => Promise<CommandDef<T>>> | undefined)?.[rawArgs[at]]
  return load ? findCommand(await load(), rawArgs.slice(at + 1), command) : [command, parent]
}

/** Runs the command line, or prints help for --help and for arguments that make no command. */
export const runMain = async <T extends ArgsDef>(command: CommandDef<T>, rawArgs: string[]): Promise<void> => {
  try {
    if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
      await showHelp(...await findCommand(command, rawArgs))
      process.exit(0)
    }

    // No command has a version of its own to print.
    if (rawArgs.length === 1 && rawArgs[0] === "--version") {
      throw Object.assign(new Error("No version specified"), { name: "CLIError" })
    }

    await runCommand(command, { rawArgs })
  } catch (error) {
    const failure = error as Error
    // citty's error for arguments it cannot use. Help says more about it than a stack.
    if (failure.name === "CLIError") {
      await showHelp(...await findCommand(command, rawArgs))
    } else {
      log.error(error, "\n")
    }

    log.error(failure.message)
    process.exit(1)
  }
}

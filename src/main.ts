#!/usr/bin/env node

// CLI entrypoint: wires top-level commands without owning runtime behavior.
import { defineCommand, runMain } from "citty"

// Each command's module loads when it is named, so the relay keeps nothing of the other commands in
// memory. Help and completion load them all, to list them.
const main = defineCommand({
  meta: {
    name: "copilot-relay",
    description:
      "Yet, just another relay for Claude Code and Codex to use a GitHub Copilot subscription.",
  },
  subCommands: {
    auth: async () => (await import("./auth")).auth,
    cache: async () => (await import("./cache")).cache,
    launch: async () => (await import("./launch")).launch,
    logs: async () => (await import("./logs")).logs,
    models: async () => (await import("./models")).models,
    replay: async () => (await import("./replay")).replay,
    restart: async () => (await import("./restart")).restart,
    setup: async () => (await import("./setup")).setup,
    start: async () => (await import("./start")).start,
    status: async () => (await import("./status")).status,
    stop: async () => (await import("./stop")).stop,
    usage: async () => (await import("./usage")).usage,
    completion: async () => (await import("./completion")).completion,
  },
})

const showUsage: typeof import("./lib/help").showHelp = async (command, parent) => {
  const { showHelp } = await import("./lib/help")
  await showHelp(command, parent)
}

// A search accepts arbitrary words. Only this leading pair selects the editing command; handing
// both the parent and a subcommand to citty would run the listing after the editor returns.
const rawArgs = process.argv.slice(2)
if (rawArgs[0] === "models" && rawArgs[1] === "select") {
  const { modelsSelect } = await import("./models-select")
  await runMain(modelsSelect, { rawArgs: rawArgs.slice(2), showUsage })
} else {
  // What follows launch's -- belongs to the client it starts, whose --help is not the relay's.
  const end = rawArgs[0] === "launch" ? rawArgs.indexOf("--") : -1
  await runMain(main, { rawArgs: end === -1 ? rawArgs : rawArgs.slice(0, end), showUsage })
}

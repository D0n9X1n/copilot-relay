#!/usr/bin/env node

// CLI entrypoint: wires top-level commands without owning runtime behavior.
import { defineCommand, runMain } from "citty"

import { auth } from "./auth"
import { cache } from "./cache"
import { completion } from "./completion"
import { showHelp } from "./lib/help"
import { logs } from "./logs"
import { models } from "./models"
import { replay } from "./replay"
import { restart } from "./restart"
import { setup } from "./setup"
import { start } from "./start"
import { status } from "./status"
import { stop } from "./stop"
import { usage } from "./usage"

const main = defineCommand({
  meta: {
    name: "copilot-relay",
    description:
      "Yet, just another relay for Claude Code and Codex to use a GitHub Copilot subscription.",
  },
  subCommands: { auth, cache, logs, models, replay, restart, setup, start, status, stop, usage, completion },
})

// A search accepts arbitrary words. Only this leading pair selects the editing command; handing
// both the parent and a subcommand to citty would run the listing after the editor returns.
const rawArgs = process.argv.slice(2)
if (rawArgs[0] === "models" && rawArgs[1] === "select") {
  const { modelsSelect } = await import("./models-select")
  await runMain(modelsSelect, { rawArgs: rawArgs.slice(2), showUsage: showHelp })
} else {
  await runMain(main, { rawArgs, showUsage: showHelp })
}

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const root = path.resolve(import.meta.dirname, "../..")

// Runs the CLI and lists the modules it loaded, by path from the repository root.
const modulesLoadedBy = (args: string[], home: string): string[] => {
  const script = `
    import { registerHooks } from "node:module"
    import { pathToFileURL } from "node:url"
    const loaded = new Set()
    const root = pathToFileURL(${JSON.stringify(`${root}/`)}).href
    registerHooks({
      resolve: (specifier, context, next) => {
        const result = next(specifier, context)
        if (result.url.startsWith(root)) loaded.add(result.url.slice(root.length).split("?")[0])
        return result
      },
    })
    process.on("exit", () => console.log("LOADED=" + JSON.stringify([...loaded])))
    process.argv = [process.execPath, "src/main.ts", ...${JSON.stringify(args)}]
    await import("./src/main.ts")
  `
  const { stdout, stderr } = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...testHomeEnv(home) },
  })
  const line = stdout.split("\n").find((text) => text.startsWith("LOADED="))
  assert.ok(line, stdout + stderr)
  return JSON.parse(line.slice("LOADED=".length)) as string[]
}

// Why: the relay runs for days, and a module it loads stays in memory all that time. So start loads
// only what serving needs. The config here is invalid, so start stops once its modules are loaded.
test("start loads no other command, setup code or TOML parser", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "relay-startup-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.mkdirSync(path.join(home, ".copilot-relay"))
  fs.writeFileSync(path.join(home, ".copilot-relay", "config.yaml"), "not a valid config line\n")

  const loaded = modulesLoadedBy(["start"], home)

  assert.ok(loaded.includes("src/routes/claude.ts"), loaded.join("\n"))
  const unneeded = /^src\/(?:auth|background|cache|completion|launch|logs|models|models-select|replay|restart|setup|status|stop|usage)\.ts$|^src\/lib\/(?:help|completion|client-|claude-|copilot-setup|setup-|background-job)|^src\/codex\/setup|smol-toml/
  assert.deepEqual(loaded.filter((file) => unneeded.test(file)), [])
})

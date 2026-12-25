import assert from "node:assert/strict"
import test from "node:test"

import { findWindowsCommand } from "../../src/lib/windows-command"

test("on Windows npm's claude shim leads to the script or the program its package holds", async () => {
  const npm = "C:\\Users\\Me You\\AppData\\Roaming\\npm"
  const packaged = `${npm}\\node_modules\\@anthropic-ai\\claude-code`
  // The shim names node.exe first; that is not the client.
  const shim = (target: string) => `SET "_prog=%dp0%\\node.exe"\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\${target}" %*`
  const find = (files: Record<string, string>) => findWindowsCommand("claude", npm, {
    exists: async (file) => Object.hasOwn(files, file),
    readText: async (file) => files[file] ?? assert.fail("missing"),
  })

  assert.deepEqual(await find({ [`${npm}\\claude.cmd`]: shim("cli.js") }), { file: process.execPath, args: [`${packaged}\\cli.js`] })
  assert.deepEqual(await find({ [`${npm}\\claude.cmd`]: shim("bin\\claude.exe") }), { file: `${packaged}\\bin\\claude.exe`, args: [] })
  assert.deepEqual(await find({ [`${npm}\\claude.exe`]: "" }), { file: `${npm}\\claude.exe`, args: [] })
  assert.equal(await find({ [`${npm}\\claude.cmd`]: "@echo another kind" }), undefined)
  assert.equal(await find({}), undefined)
})

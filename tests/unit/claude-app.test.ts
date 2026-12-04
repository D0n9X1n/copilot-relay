import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { AppConfig } from "../../src/lib/app-config"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-gateway-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CODEX_HOME = path.join(home, ".codex")
process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude")
process.env.LOCALAPPDATA = home
process.env.XDG_CONFIG_HOME = home
const { planClientSetup, applyClientSetup } = await import("../../src/lib/client-setup")

test("Desktop gives manual gateway configuration with real Claude identities and leaves private stores alone", async () => {
  const context = {
    appConfig: { models: ["other-vendor", "claude-opus-5"], claudeUpstreamApi: "auto", apiKey: "sensitive-key", copilotBaseUrl: "http://upstream.invalid" } as AppConfig,
    catalog: { baseUrl: "http://upstream.invalid", models: new Map([
      ["other-vendor", { supportedEndpoints: ["/responses"] }],
      ["claude-opus-5", { supportedEndpoints: ["/v1/messages"], name: "Friendly Opus" }],
    ]) },
    baseUrl: "http://127.0.0.1:4142", force: true,
  }
  const plan = await planClientSetup(["claude-code-app"], context)
  const [outcome] = await applyClientSetup(plan)
  assert.equal(outcome!.status, "manual")
  assert.match(outcome!.detail ?? "", /inferenceModels.*"name":"claude-opus-5","labelOverride":"Friendly Opus"/)
  assert.match(outcome!.detail ?? "", /other-vendor.*unsupported/i)
  assert.doesNotMatch(JSON.stringify(plan), /sensitive-key|claude-sonnet-relay/)
  assert.deepEqual(await fs.readdir(home), [])
})

test("Desktop does not advertise an incompatible vendor even if its gateway ID starts with claude", async () => {
  const { planClaudeDesktop } = await import("../../src/lib/claude-app")
  const plan = planClaudeDesktop("http://localhost:4142", [{ id: "claude-gpt-custom" }])
  assert.equal(plan.status, "manual")
  assert.match(plan.detail ?? "", /claude-gpt-custom: unsupported/i)
  assert.doesNotMatch(plan.detail ?? "", /inferenceModels/)
})

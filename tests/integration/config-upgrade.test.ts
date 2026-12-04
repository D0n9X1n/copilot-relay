import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const oldKeys = ["gpt_model", "opusModel", "claudeSetup", "codex_setup"]
const secret = "upgrade-private-sentinel"
const original = ["# saved settings", ...oldKeys.map((key) => `${key}: ${secret}`), "port: 4915"].join("\r\n")
const freshModels = ["gpt-6.2-astra", "claude-opus-5.5"]
const originalClient = '{"theme":"dark"}\n'

const fixture = async (t: TestContext) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-upgrade-"))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const app = path.join(home, ".copilot-relay")
  const env = testHomeEnv(home)
  const config = path.join(app, "config.yaml")
  const client = path.join(env.CLAUDE_CONFIG_DIR, "settings.json")
  await fs.mkdir(app)
  await fs.mkdir(env.CLAUDE_CONFIG_DIR)
  await fs.writeFile(config, original)
  await fs.writeFile(client, originalClient)

  const run = async (args: string[]) => {
    // Run the real CLI and auth/cache stack, but no socket can be opened or listener bound.
    // Report dispatch attempts explicitly so a catch in the CLI cannot conceal one.
    const script = `
      import net from "node:net";
      import { Agent, MockAgent } from "undici";
      const blocked = () => { console.error("UNEXPECTED_SOCKET"); throw new Error("offline"); };
      net.Socket.prototype.connect = blocked;
      net.Server.prototype.listen = blocked;
      globalThis.fetch = blocked;
      const mock = new MockAgent();
      mock.disableNetConnect();
      const github = mock.get("https://api.github.com");
      github.intercept({ path: "/user" }).reply(200, { login: "fixture" });
      github.intercept({ path: "/copilot_internal/v2/token" }).reply(200, { token: "cached-test-token", refresh_in: 3600 });
      const data = [...${JSON.stringify(freshModels)}, "gpt-manual"].map((id) => ({
        id, name: id, supported_endpoints: ["/responses", "/chat/completions", "/v1/messages"], capabilities: { type: "chat" }
      }));
      mock.get("https://api.githubcopilot.com").intercept({ path: "/models" }).reply(200, { data });
      Agent.prototype.dispatch = (options, handler) => {
        console.error("FIXTURE_DISPATCH", options.path);
        return mock.get(String(options.origin)).dispatch(options, handler);
      };
      process.argv = [process.execPath, "src/main.ts", ...${JSON.stringify(args)}];
      await import("./src/main.ts");
      await mock.close();
    `
    return new Promise<{ code: number; output: string }>((resolve, reject) => {
      const child = execFile(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
        cwd: path.resolve(import.meta.dirname, "../.."), timeout: 60_000,
        // Do not leak authentication, alternate providers or real profile overrides into the child.
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TMP: os.tmpdir(), TEMP: os.tmpdir(), TSX_DISABLE_CACHE: "1", NO_COLOR: "1", ...env },
      }, (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== "number")) {
          reject(error)
          return
        }

        resolve({ code: Number(error?.code ?? 0), output: stdout + stderr })
      })
      child.stdin?.end()
    })
  }

  return { app, client, config, run }
}

const commands = [
  ["start"], ["models"], ["models", "select"], ["models", "select", "gpt-manual"],
  ["setup"], ["setup", "claude-code-cli", "--yes"],
]

for (const args of commands) {
  test(`${args.join(" ")} rejects old keys before authentication, writes or a listener`, async (t) => {
    const f = await fixture(t)
    const before = await fs.stat(f.config)
    const result = await f.run(args)
    assert.equal(result.code, 1, result.output)
    for (const [index, key] of oldKeys.entries()) {
      assert.ok(result.output.includes(`${key} (line ${index + 2})`), result.output)
    }

    assert.match(result.output, /copilot-relay setup/)
    assert.match(result.output, /manually/)
    assert.doesNotMatch(result.output, /upgrade-private-sentinel|FIXTURE_DISPATCH|UNEXPECTED_SOCKET/)
    assert.equal(await fs.readFile(f.config, "utf8"), original)
    assert.equal((await fs.stat(f.config)).ino, before.ino)
    assert.equal((await fs.stat(f.config)).mtimeMs, before.mtimeMs)
    assert.equal(await fs.readFile(f.client, "utf8"), originalClient)
    await assert.rejects(fs.stat(path.join(f.app, "github_token")), { code: "ENOENT" })
    await assert.rejects(fs.stat(path.join(f.app, "copilot-relay.pid")), { code: "ENOENT" })
  })
}

for (const recovery of ["move aside", "manual edit"]) {
  test(`setup succeeds after explicit ${recovery} recovery without importing the old keys`, async (t) => {
    const f = await fixture(t)
    await fs.rename(f.config, f.config + ".saved")
    const manual = "# keep the local port\r\nport: 4915\r\nmodels:\r\n  - gpt-manual"
    if (recovery === "manual edit") {
      await fs.writeFile(f.config, manual)
    }

    await fs.writeFile(path.join(f.app, "github_token"), "test-github-token")
    await fs.writeFile(path.join(f.app, "copilot_token.json"), JSON.stringify({ token: "cached-test-token", refreshedAt: Date.now(), refreshIn: 3600 }))
    const result = await f.run(["setup", "claude-code-cli", "--yes"])
    assert.equal(result.code, 0, result.output)
    assert.doesNotMatch(result.output, /UNEXPECTED_SOCKET|upgrade-private-sentinel/)
    const settings = JSON.parse(await fs.readFile(f.client, "utf8"))
    const expected = recovery === "move aside" ? freshModels : ["gpt-manual"]
    assert.deepEqual(settings.modelPicker.options.map((option: { model: string }) => option.model), expected)
    assert.equal(settings.theme, "dark")
    const written = await fs.readFile(f.config, "utf8")
    if (recovery === "manual edit") {
      assert.ok(written.startsWith(manual))
    } else {
      assert.match(written, /^port: 4142$/m)
    }

    assert.equal(await fs.readFile(f.config + ".saved", "utf8"), original)
    assert.doesNotMatch(written, /^(gptModel|gpt_model|opusModel|opus_model|claudeSetup|claude_setup|codexSetup|codex_setup):/m)
  })
}

import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const secret = "upgrade-private-sentinel"
const original = ["# saved settings", "gpt_model: GPT-manual[1m]", "opusModel: claude-opus-5.5", "claudeSetup: true", "codex_setup: TRUE", `apiKey: ${secret}`, "updateCheck: false", "port: 4915"].join("\r\n")
const invalid = original.replace("codex_setup: TRUE", `codex_setup: ${secret}`)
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

  const signIn = async () => {
    await fs.writeFile(path.join(app, "github_token"), "test-github-token")
    await fs.writeFile(path.join(app, "copilot_token.json"), JSON.stringify({ token: "cached-test-token", refreshedAt: Date.now(), refreshIn: 3600 }))
  }

  const run = async (args: string[], steps?: Array<[string, string, string?]>) => {
    // Run the real CLI and auth/cache stack, but no socket can be opened or listener bound.
    // Report dispatch attempts explicitly so a catch in the CLI cannot conceal one.
    const script = `
      import net from "node:net";
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      // A private HOME does not isolate a global process scan. No child sees a live process
      // table, can start an inspection utility, or can send a signal, even on regression.
      childProcess.execFile = () => { throw new Error("UNEXPECTED_PROCESS"); };
      childProcess.execFile[promisify.custom] = async (file, args) => {
        console.error("FIXTURE_PROCESS", file, ...args);
        if (file === "launchctl") throw Object.assign(new Error("no such job"), { code: 113 });
        return { stdout: "", stderr: "" };
      };
      process.kill = () => { throw new Error("UNEXPECTED_SIGNAL"); };
      syncBuiltinESMExports();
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
      const command = [process.execPath, "--import", "tsx", "--input-type=module", "--eval", script]
      const launcher = steps ? ["python3", "-I", path.resolve(import.meta.dirname, "models-select-pty.py"), JSON.stringify(steps), "[24,100]", ...command] : command
      const child = execFile(launcher[0], launcher.slice(1), {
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

  return { app, client, config, env, run, signIn }
}

const commands = [
  ["start"], ["restart"], ["models"], ["models", "select"], ["models", "select", "gpt-manual"],
  ["setup"], ["setup", "claude-code-cli", "--yes"],
]

for (const args of commands) {
  test(`${args.join(" ")} rejects a malformed setup flag before authentication, writes or a listener`, async (t) => {
    const f = await fixture(t)
    await fs.writeFile(f.config, invalid)
    const before = await fs.stat(f.config)
    const result = await f.run(args)
    assert.equal(result.code, 1, result.output)
    assert.match(result.output, /Invalid codex_setup: expected true or false/)
    assert.doesNotMatch(result.output, /upgrade-private-sentinel|FIXTURE_DISPATCH|FIXTURE_PROCESS|UNEXPECTED_SOCKET|move .*aside/i)
    assert.equal(await fs.readFile(f.config, "utf8"), invalid)
    await assert.rejects(fs.stat(path.join(f.app, "backups")), { code: "ENOENT" })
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

    await f.signIn()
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

for (const [args, code, evidence] of [
  [["models"], 0, /gpt-manual/i], [["status", "--json"], 1, /"gpt-manual"/],
  [["stop"], 0, /(?:-iTCP:|-LocalPort )4915/], [["cache", "--json"], 0, /"gpt-manual"/],
  [["completion", "--models"], 0, /gpt-manual\r?\nclaude-opus-5.5/],
] as const) {
  test(`${args.join(" ")} uses the old configuration without converting or backing up`, async (t) => {
    const f = await fixture(t)
    await f.signIn()
    const before = await fs.stat(f.config)
    const result = await f.run([...args])
    assert.equal(result.code, code, result.output)
    assert.match(result.output, evidence)
    assert.doesNotMatch(result.output, /upgrade-private-sentinel|UNEXPECTED_SOCKET|UNEXPECTED_PROCESS|UNEXPECTED_SIGNAL/)
    assert.equal(await fs.readFile(f.config, "utf8"), original)
    assert.equal((await fs.stat(f.config)).mtimeMs, before.mtimeMs)
    assert.equal(await fs.readFile(f.client, "utf8"), originalClient)
    await assert.rejects(fs.stat(path.join(f.app, "backups")), { code: "ENOENT" })
  })
}

test("named setup converts and applies only the named client, ignoring both old setup flags", async (t) => {
  const f = await fixture(t)
  await f.signIn()
  const result = await f.run(["setup", "claude-code-cli", "--yes"])
  assert.equal(result.code, 0, result.output)
  assert.doesNotMatch(result.output, /upgrade-private-sentinel|UNEXPECTED_SOCKET/)
  const saved = await fs.readFile(f.config, "utf8")
  assert.match(saved, /models:\r\n  - gpt-manual\r\n  - claude-opus-5.5/)
  assert.match(saved, /port: 4915/)
  assert.doesNotMatch(saved, /gpt_model:|opusModel:|claudeSetup:|codex_setup:/)
  const client = JSON.parse(await fs.readFile(f.client, "utf8"))
  assert.deepEqual(client.modelPicker.options.map((option: { model: string }) => option.model), ["gpt-manual", "claude-opus-5.5"])
  assert.equal(client.theme, "dark")
  await assert.rejects(fs.stat(path.join(f.env.CODEX_HOME, "config.toml")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(f.app, "codex-models.json")), { code: "ENOENT" })
})

for (const stale of [false, true]) {
  test(`a ${stale ? "stale" : "cancelled"} setup review does not convert an old file`, { skip: process.platform === "win32" }, async (t) => {
    const f = await fixture(t)
    await f.signIn()
    const marker = "Ctrl-C: cancel"
    const result = await f.run(["setup", "claude-code-cli"], [stale ? [marker, "\r", f.config] : [marker, "\u0003"]])
    assert.equal(result.code, stale ? 1 : 0, result.output)
    assert.match(result.output, stale ? /concurrent edit/i : /Cancelled/)
    assert.equal(await fs.readFile(f.config, "utf8"), original + (stale ? "# concurrent edit\n" : ""))
    assert.equal(await fs.readFile(f.client, "utf8"), originalClient)
    await assert.rejects(fs.stat(path.join(f.app, "backups")), { code: "ENOENT" })
  })
}

test("stop still performs verified discovery without a port hint when old settings are invalid", async (t) => {
  const f = await fixture(t)
  await fs.writeFile(f.config, invalid)
  const result = await f.run(["stop"])
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /without a port hint/)
  assert.match(result.output, /FIXTURE_PROCESS/)
  assert.doesNotMatch(result.output, /-iTCP:|-LocalPort |UNEXPECTED_SIGNAL|upgrade-private-sentinel/)
  assert.equal(await fs.readFile(f.config, "utf8"), invalid)
  await assert.rejects(fs.stat(path.join(f.app, "backups")), { code: "ENOENT" })
})

test("restart converts before verified discovery and upstream preflight", async (t) => {
  const f = await fixture(t)
  await f.signIn()
  const result = await f.run(["restart"])
  // No completion is stubbed, so preflight fails without ever starting a listener.
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /Startup preflight failed/)
  assert.match(result.output, /(?:-iTCP:|-LocalPort )4915/)
  assert.doesNotMatch(result.output, /UNEXPECTED_SOCKET|UNEXPECTED_SIGNAL|upgrade-private-sentinel/)
  const notice = result.output.split(/\r?\n/).find((line) => /backups[/\\]/.test(line))
  assert.ok(notice && path.isAbsolute(notice))
  assert.equal(await fs.readFile(notice, "utf8"), original)
  assert.match(await fs.readFile(f.config, "utf8"), /models:\r\n  - gpt-manual\r\n  - claude-opus-5.5/)
  assert.equal(await fs.readFile(f.client, "utf8"), originalClient)
})

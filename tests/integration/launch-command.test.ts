import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs/promises"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { stripVTControlCharacters } from "node:util"

import { closedPort, replyJson, startFakeGitHub, withoutProxyVariables } from "../fixtures/network"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// Runs the real CLI with a fake `claude` on PATH, a mock Copilot and a stand-in for GitHub. Every
// child has its own home, so nothing here reaches a real relay, client profile or account.
const entry = fileURLToPath(new URL("../../src/main.ts", import.meta.url))
const cwd = fileURLToPath(new URL("../../", import.meta.url))
const apiKey = "launch-fixture-key-0001"
const posixOnly = { skip: process.platform === "win32" ? "Windows has no POSIX signals" : false }

const github = await startFakeGitHub((_url, _request, response) => replyJson(response, { login: "fixture-user" }))
test.after(() => github.close())

// Records what it was started with, sends one background request as Claude Code would, then leaves
// with the asked exit code, or stays until the test creates its release file or removes its home.
const fakeClaude = `
const fs = require("node:fs")
const args = process.argv.slice(2)
const file = args[args.indexOf("--settings") + 1]
const settings = JSON.parse(fs.readFileSync(file, "utf8"))
const { FAKE_CLAUDE_RECORD: record, FAKE_CLAUDE_EXIT: code } = process.env
process.on("SIGINT", () => fs.writeFileSync(record + ".interrupted", ""))
fetch(settings.env.ANTHROPIC_BASE_URL + "/v1/messages", {
  method: "POST",
  headers: { authorization: "Bearer " + settings.env.ANTHROPIC_AUTH_TOKEN, "content-type": "application/json" },
  body: JSON.stringify({ model: settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, max_tokens: 16, messages: [{ role: "user", content: "Title" }] }),
}).then((response) => {
  const modes = [file, require("node:path").dirname(file)].map((target) => fs.statSync(target).mode & 0o777)
  fs.writeFileSync(record + ".part", JSON.stringify({ args, file, settings, modes, status: response.status, pid: process.pid }))
  fs.renameSync(record + ".part", record)
  if (code !== undefined) process.exit(Number(code))
  setInterval(() => (fs.existsSync(record + ".release") || !fs.existsSync(record)) && process.exit(0), 50)
})
`
const npmShim = "@ECHO off\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n"

interface Session {
  args: Array<string>
  file: string
  settings: { env: Record<string, string>; model: string }
  modes: Array<number>
  status: number
  pid: number
}

interface Fixture {
  appDir: string
  bin: string
  env: NodeJS.ProcessEnv
  home: string
  port: number
}

const listen = async (t: TestContext, handler: RequestListener, port = 0): Promise<number> => {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return (server.address() as AddressInfo).port
}

const install = async (t: TestContext, options: { chatStatus?: number } = {}): Promise<Fixture> => {
  const upstream = await listen(t, async (request, response) => {
    let body = ""
    for await (const chunk of request) {
      body += String(chunk)
    }

    const model = (id: string, output: number) => ({
      id,
      supported_endpoints: ["/chat/completions"],
      billing: { token_prices: { batch_size: 1_000_000, default: { input_price: 100, output_price: output } } },
      capabilities: { type: "chat", limits: { max_context_window_tokens: 128_000, max_prompt_tokens: 96_000, max_output_tokens: 32_000 }, supports: {} },
    })
    if (request.url === "/models") {
      replyJson(response, { data: [model("dear-model", 900), model("cheap-model", 200)] })
      return
    }

    replyJson(response, {
      id: "chat_fixture", created: 1, model: (JSON.parse(body) as { model: string }).model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }, options.chatStatus)
  })
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-launch-"))
  t.after(() => fs.rm(home, { force: true, recursive: true, maxRetries: 10, retryDelay: 200 }))
  const appDir = path.join(home, ".copilot-relay")
  const bin = path.join(home, "bin")
  const temporary = path.join(home, "tmp")
  const script = path.join(bin, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
  for (const dir of [appDir, path.join(home, ".claude"), path.dirname(script), temporary]) {
    await fs.mkdir(dir, { recursive: true })
  }

  if (process.platform === "win32") {
    await fs.writeFile(script, fakeClaude)
    await fs.writeFile(path.join(bin, "claude.cmd"), npmShim)
  } else {
    await fs.writeFile(path.join(bin, "claude"), `#!${process.execPath}\n${fakeClaude}`, { mode: 0o755 })
  }

  const port = await closedPort()
  await fs.writeFile(path.join(appDir, "github_token"), "github-fixture-token\n")
  await fs.writeFile(path.join(appDir, "copilot_token.json"), JSON.stringify({ token: "copilot-fixture-token", refreshedAt: Date.now(), refreshIn: 86400 }))
  await fs.writeFile(path.join(appDir, "config.yaml"), [
    `port: ${port}`, `apiKey: ${apiKey}`, `copilotBaseUrl: http://127.0.0.1:${upstream}`, "models:", "  - dear-model", "  - cheap-model", "",
  ].join("\n"))
  const loader = path.join(home, "network-loader.mjs")
  await fs.writeFile(loader, `
const network = await import(${JSON.stringify(new URL("../fixtures/network.ts", import.meta.url).href)});
network.redirectGitHubTo(${JSON.stringify(github.origin)});
network.refuseExternalConnections();
`)
  return {
    appDir, bin, home, port,
    env: {
      ...withoutProxyVariables(process.env), ...testHomeEnv(home), NO_COLOR: "1", CONSOLA_LEVEL: "3",
      PATH: bin + path.delimiter + process.env.PATH, TMPDIR: temporary, TMP: temporary, TEMP: temporary,
      NODE_OPTIONS: `--import=tsx --import=${pathToFileURL(loader).href}`,
      // What a shell set up for another provider holds; no request may use it.
      ANTHROPIC_MODEL: "shell-model",
    },
  }
}

const until = async (what: string, ready: () => Promise<boolean> | boolean, limitMs = 60_000): Promise<void> => {
  const deadline = Date.now() + limitMs
  while (!await ready()) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)
const answers = (baseUrl: string): Promise<boolean> => fetch(`${baseUrl}/healthz`).then((response) => response.ok, () => false)
const gone = (baseUrl: string): Promise<void> => until(`${baseUrl} stops`, async () => !await answers(baseUrl), 20_000)

interface Launch {
  child: ChildProcess
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  output: () => string
  release: () => Promise<void>
  session: () => Promise<Session>
}

const run = (t: TestContext, fixture: Fixture, args: Array<string>, env: NodeJS.ProcessEnv = {}): Launch => {
  const record = path.join(fixture.home, `session-${Math.random().toString(36).slice(2)}`)
  const child = spawn(process.execPath, ["--import", "tsx", entry, ...args], {
    cwd, env: { ...fixture.env, FAKE_CLAUDE_RECORD: record, ...env }, stdio: ["ignore", "pipe", "pipe"],
    // Its own process group, so a test can send Ctrl+C to all of it as a terminal does.
    detached: process.platform !== "win32",
  })
  let output = ""
  for (const stream of [child.stdout!, child.stderr!]) {
    stream.on("data", (chunk) => {
      output += String(chunk)
    })
  }

  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  const release = () => fs.writeFile(`${record}.release`, "")
  t.after(async () => {
    await release().catch(() => {})
    child.kill("SIGKILL")
  })
  return {
    child, exit, release,
    output: () => stripVTControlCharacters(output),
    session: async () => {
      await until("the fake claude starts", async () => {
        // Read first: a client that leaves at once writes its record before the launcher ends.
        const ended = child.exitCode !== null
        const started = await exists(record)
        assert.ok(started || !ended, output)
        return started
      })
      return JSON.parse(await fs.readFile(record, "utf8")) as Session
    },
  }
}

test("a session gets a private relay when another program holds the port, and leaves nothing behind", { timeout: 90_000 }, async (t) => {
  const fixture = await install(t)
  const heard: Array<string> = []
  await listen(t, (request, response) => {
    heard.push(JSON.stringify([request.url, request.headers]))
    replyJson(response, { ok: true, version: "0.0.0" })
  }, fixture.port)
  const config = await fs.readFile(path.join(fixture.appDir, "config.yaml"), "utf8")
  const userSettings = path.join(fixture.home, ".claude", "settings.json")
  await fs.writeFile(userSettings, "not even JSON")

  const launch = run(t, fixture, ["launch", "claude", "--", "--resume", "a \"b\" & c", "--help"])
  const { args, file, settings, modes, status } = await launch.session()
  assert.deepEqual(args, ["--settings", file, "--resume", "a \"b\" & c", "--help"])
  assert.equal(status, 200, "the background model is accepted")
  assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "cheap-model")
  assert.equal(settings.model, "dear-model")
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, apiKey)
  assert.equal(settings.env.ANTHROPIC_MODEL, "")
  const baseUrl = settings.env.ANTHROPIC_BASE_URL!
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.notEqual(baseUrl, `http://127.0.0.1:${fixture.port}`)
  if (process.platform !== "win32") {
    assert.deepEqual(modes, [0o600, 0o700])
  }

  assert.equal(await exists(path.join(fixture.appDir, "copilot-relay.pid")), false)
  await launch.release()
  assert.deepEqual(await launch.exit, { code: 0, signal: null }, launch.output())
  await gone(baseUrl)
  // A session shorter than the save interval is still in the usage totals.
  await until("the private relay saves its usage", () => exists(path.join(fixture.appDir, "usage.json")), 20_000)
  assert.equal(await exists(path.dirname(file)), false)
  assert.equal(await fs.readFile(userSettings, "utf8"), "not even JSON")
  assert.equal(await fs.readFile(path.join(fixture.appDir, "config.yaml"), "utf8"), config)
  assert.doesNotMatch(heard.join("\n"), new RegExp(apiKey))
  assert.doesNotMatch(launch.output(), new RegExp(apiKey))
})

test("a running relay is reused and keeps running, and the exit code is Claude Code's own", { timeout: 120_000 }, async (t) => {
  const fixture = await install(t)
  const baseUrl = `http://127.0.0.1:${fixture.port}`
  const relay = run(t, fixture, ["start"])
  await until("the relay starts", () => answers(baseUrl))

  const launch = run(t, fixture, ["launch", "claude"], { FAKE_CLAUDE_EXIT: "7" })
  const { settings } = await launch.session()
  assert.equal(settings.env.ANTHROPIC_BASE_URL, baseUrl)
  assert.deepEqual(await launch.exit, { code: 7, signal: null }, launch.output())
  assert.equal(await answers(baseUrl), true)
  relay.child.kill("SIGTERM")
  await relay.exit
})

test("two sessions have separate relays, and closing the first leaves the second running", { timeout: 120_000 }, async (t) => {
  const fixture = await install(t)
  const first = run(t, fixture, ["launch", "claude"])
  const second = run(t, fixture, ["launch", "claude"])
  const [one, two] = (await Promise.all([first.session(), second.session()])).map(({ settings }) => settings.env.ANTHROPIC_BASE_URL!)
  assert.notEqual(one, two)
  await first.release()
  await first.exit
  await gone(one!)
  assert.equal(await answers(two!), true)
  await second.release()
  await second.exit
  await gone(two!)
})

test("Ctrl+C stays with Claude Code and does not stop its relay", { ...posixOnly, timeout: 90_000 }, async (t) => {
  const launch = run(t, await install(t), ["launch", "claude"])
  const { file, settings } = await launch.session()
  process.kill(-launch.child.pid!, "SIGINT")
  await until("the fake claude hears Ctrl+C", () => fs.readdir(path.dirname(path.dirname(path.dirname(file))))
    .then((names) => names.some((name) => name.endsWith(".interrupted"))))
  assert.equal(launch.child.exitCode, null)
  assert.equal(await answers(settings.env.ANTHROPIC_BASE_URL!), true)
  await launch.release()
  assert.deepEqual(await launch.exit, { code: 0, signal: null })
  await gone(settings.env.ANTHROPIC_BASE_URL!)
})

for (const signal of ["SIGTERM", "SIGHUP"] as const) {
  test(`${signal} ends Claude Code first, then its relay and settings file`, { ...posixOnly, timeout: 90_000 }, async (t) => {
    const launch = run(t, await install(t), ["launch", "claude"])
    const { file, settings } = await launch.session()
    launch.child.kill(signal)
    assert.deepEqual(await launch.exit, { code: 143, signal: null })
    await gone(settings.env.ANTHROPIC_BASE_URL!)
    assert.equal(await exists(path.dirname(file)), false)
  })
}

test("a killed launcher takes its relay with it", { timeout: 90_000 }, async (t) => {
  const launch = run(t, await install(t), ["launch", "claude"])
  const { settings } = await launch.session()
  launch.child.kill("SIGKILL")
  await gone(settings.env.ANTHROPIC_BASE_URL!)
})

test("a launch that cannot work says why in one line and exits 1", { timeout: 120_000 }, async (t) => {
  const fixture = await install(t)
  const empty = path.join(fixture.home, "empty")
  await fs.mkdir(empty)
  for (const [args, env, reason] of [
    [["launch", "claude"], { PATH: empty }, /^Claude Code was not found on PATH\./],
    [["launch", "codex"], {}, /^Usage: copilot-relay launch claude/],
    [["launch", "claude", "--resume"], {}, /^Usage: copilot-relay launch claude/],
    [["launch", "claude", "--", "--settings=mine.json"], {}, /--settings/],
  ] as const) {
    const launch = run(t, fixture, [...args], env)
    assert.deepEqual(await launch.exit, { code: 1, signal: null }, launch.output())
    assert.match(launch.output(), reason)
    assert.equal(launch.output().trim().split("\n").length, 1, launch.output())
  }
})

test("a private relay that cannot start gives its reason instead of starting Claude Code", { timeout: 90_000 }, async (t) => {
  const launch = run(t, await install(t, { chatStatus: 400 }), ["launch", "claude"])
  assert.deepEqual(await launch.exit, { code: 1, signal: null }, launch.output())
  assert.match(launch.output(), /The relay did not start\. Reason: Startup preflight failed/)
})

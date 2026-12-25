#!/usr/bin/env node
// Verify a candidate's immutable bytes, then run only its packed JavaScript.
// No registry, real credentials, inference, installed CLI, or source imports.
import assert from "node:assert/strict"
import { execFile, fork } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify, stripVTControlCharacters } from "node:util"

const execute = promisify(execFile)

// Feed the verified bytes directly: GNU tar interprets Windows drive colons as
// remote hosts, and reopening the path would not guarantee the hashed bytes.
const tarBytes = (args, bytes, cwd) => new Promise((resolve, reject) => {
  let inputError
  const child = execFile("tar", args, { cwd }, (error, stdout) => {
    if (error || inputError) {
      reject(error ?? inputError)
    } else {
      resolve(stdout)
    }
  })

  // A rejecting tar may close stdin early; wait for its exit/stderr rather than
  // letting EPIPE escape as an unhandled event.
  child.stdin.on("error", (error) => {
    inputError = error
  })
  child.stdin.end(bytes)
})

const root = fileURLToPath(new URL("../", import.meta.url))
const argv = process.argv.slice(2)
const verifyOnly = argv[0] === "--verify"
if (verifyOnly) {
  argv.shift()
}

const [directory, name, version] = argv
assert.equal(argv.length, 3, "Usage: package-smoke.mjs [--verify] <directory> <package-name> <version>")
assert.match(name, /^(?:@[a-z0-9][a-z0-9-]*\/)?copilot-relay$/)
assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)

// npm pack names a scoped package's tarball without the "@" and with "-" for "/".
const filename = `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`
const candidate = path.resolve(directory, filename)
assert.deepEqual(
  (await fs.readdir(directory)).sort(),
  ["SHA256SUMS", filename].sort(),
  "candidate directory must contain only its tarball and SHA256SUMS",
)
for (const file of [candidate, path.resolve(directory, "SHA256SUMS")]) {
  assert.ok((await fs.lstat(file)).isFile(), "candidate assets must be regular files, not symlinks")
}

const bytes = await fs.readFile(candidate)
const checksum = createHash("sha256").update(bytes).digest("hex")
assert.equal(
  await fs.readFile(path.join(directory, "SHA256SUMS"), "utf8"),
  `${checksum}  ${filename}\n`,
  "candidate checksum mismatch",
)

const work = await fs.mkdtemp(path.join(tmpdir(), "copilot-relay-package-smoke-"))
// Declared outside the try so the finally block can stop whatever was started.
let upstream
let child
let childExit
try {
  const unpacked = path.join(work, "unpacked")
  const home = path.join(work, "home")
  await fs.mkdir(unpacked)
  await fs.mkdir(home)

  // Candidate tarballs originate in our pack job, but reject unexpected members
  // before extraction rather than allowing path traversal in a smoke fixture.
  const listing = await tarBytes(["-tzf", "-"], bytes, unpacked)
  for (const member of listing.trim().split(/\r?\n/)) {
    assert.ok(
      member.startsWith("package/")
      && !member.includes("\\")
      && !member.split("/").includes(".."),
      "unsafe archive member",
    )
  }

  await tarBytes(["-xzf", "-"], bytes, unpacked)
  const installed = path.join(unpacked, "package")
  const manifest = JSON.parse(await fs.readFile(path.join(installed, "package.json"), "utf8"))
  assert.equal(manifest.name, name)
  assert.equal(manifest.version, version)
  assert.equal(manifest.bin["copilot-relay"], "dist/main.js")
  const entry = path.join(installed, manifest.bin["copilot-relay"])
  assert.ok((await fs.stat(entry)).size > 0, "packed CLI is missing")
  await fs.access(path.join(installed, "config.default.yaml"))

  if (verifyOnly) {
    console.log(`${name}@${version}: checksum and manifest ok`)
  } else {
    // Use only production dependencies already installed by npm ci in this
    // matrix leg. A real copy, not a link to the checkout, proves src and dev
    // tooling cannot supply a missing packaged file or dynamic tokenizer asset.
    const lock = JSON.parse(await fs.readFile(path.join(root, "package-lock.json"), "utf8"))
    // packages[""] is the root project; every other key is an installed path.
    assert.deepEqual(manifest.dependencies, lock.packages[""].dependencies)

    // dist/ holds the gpt-tokenizer encodings the relay loads. An install must not download that
    // package too, and its MIT license must travel with the copied code.
    assert.equal(manifest.dependencies["gpt-tokenizer"], undefined)
    assert.equal(
      await fs.readFile(path.join(installed, "dist", "gpt-tokenizer-LICENSE"), "utf8"),
      await fs.readFile(path.join(root, "node_modules", "gpt-tokenizer", "LICENSE"), "utf8"),
    )

    for (const [location, dependency] of Object.entries(lock.packages)) {
      if (!location || dependency.dev) {
        continue
      }

      assert.ok(location.startsWith("node_modules/") && !location.split("/").includes(".."))
      const source = path.join(root, location)
      const actual = JSON.parse(await fs.readFile(path.join(source, "package.json"), "utf8"))
      assert.equal(actual.version, dependency.version, `npm ci required: ${location}`)
      await fs.mkdir(path.dirname(path.join(installed, location)), { recursive: true })
      await fs.cp(source, path.join(installed, location), { recursive: true, dereference: true })
    }

    // os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|SystemRoot|WINDIR|ComSpec|PATHEXT)$/i.test(key))),
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, ".codex"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      COPILOT_HOME: path.join(home, ".copilot"),
      COPILOT_PROVIDERS_CONFIG: path.join(home, ".copilot", "providers.json"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      TMPDIR: work,
      TEMP: work,
      TMP: work,
      CI: "true",
      FORCE_COLOR: "0",
      CONSOLA_LEVEL: "3",
    }

    // Seed existing installations: the Codex app and CLI read the same TOML. The Copilot app
    // has no public file writer; a sentinel stands in for its private provider storage.
    let appData = env.XDG_CONFIG_HOME
    if (process.platform === "darwin") {
      appData = path.join(home, "Library", "Application Support")
    } else if (process.platform === "win32") {
      appData = env.LOCALAPPDATA
    }

    const profiles = [
      [path.join(env.CLAUDE_CONFIG_DIR, "settings.json"), '{"theme":"dark"}'],
      [path.join(appData, "Claude-3p", "claude_desktop_config.json"), '{}'],
      [path.join(env.CODEX_HOME, "config.toml"), 'model = "custom"\n'],
      [env.COPILOT_PROVIDERS_CONFIG, '{}'],
      [path.join(appData, "GitHub Copilot", "provider-sentinel"), 'private app settings'],
    ]
    for (const [file, contents] of profiles) {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, contents)
    }

    // Check for new files as well as replaced, removed or modified ones. Exclude only the
    // relay's own runtime directory; its Codex catalog is checked separately below.
    const clientSnapshot = async () => {
      const entries = []
      const visit = async (directory) => {
        for (const name of (await fs.readdir(directory)).sort()) {
          if (directory === home && name === ".copilot-relay") {
            continue
          }

          const file = path.join(directory, name)
          const stat = await fs.lstat(file)
          entries.push([path.relative(home, file), stat.mode, stat.ino, stat.mtimeMs])
          if (stat.isDirectory()) {
            await visit(file)
          } else {
            assert.ok(stat.isFile())
            entries.push(await fs.readFile(file))
          }
        }
      }

      await visit(home)
      return entries
    }

    const beforeStart = await clientSnapshot()

    // Preloaded into each child with --import. Sockets may reach only the mock
    // upstream, the mock upstream answers GitHub's user lookup, the global fetch
    // is never allowed, every listener takes a kernel-chosen port and reports it
    // over IPC, and "shutdown" raises SIGTERM.
    const guard = path.join(installed, "smoke-guard.mjs")
    await fs.writeFile(guard, `
      import fs from "node:fs/promises";
      import net from "node:net";
      import { syncBuiltinESMExports } from "node:module";
      import { Agent } from "undici";
      // The relay sends Copilot and GitHub calls through its own undici dispatcher, not the
      // global fetch. Its GitHub user lookup goes to the mock upstream; any other
      // request off this machine is left to the socket guard below, which blocks it.
      const dispatch = Agent.prototype.dispatch;
      Agent.prototype.dispatch = function (options, handler) {
        const github = new URL(String(options.origin)).origin === "https://api.github.com";
        if (github && options.method === "GET" && options.path === "/user") {
          options = { ...options, origin: "http://127.0.0.1:" + process.env.SMOKE_UPSTREAM_PORT, path: "/github/user" };
        }
        return dispatch.call(this, options, handler);
      };
      // Guard the socket layer too: the relay uses its own undici dispatcher.
      const connect = net.Socket.prototype.connect;
      net.Socket.prototype.connect = function (...args) {
        const options = Array.isArray(args[0]) ? args[0][0] : args[0];
        const port = typeof options === "object" ? options.port : options;
        const host = typeof options === "object" ? options.host : args[1];
        // The relay asks its own address whether another relay runs there. Nothing
        // listens on that port here, so the answer is the one a free port gives.
        if (host === "127.0.0.1" && Number(port) === 65535) {
          process.nextTick(() => this.destroy(Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })));
          return this;
        }

        if (host !== "127.0.0.1" || Number(port) !== Number(process.env.SMOKE_UPSTREAM_PORT)) {
          fs.writeFile(process.env.SMOKE_VIOLATION, "blocked socket").catch(() => {});
          throw new Error("SMOKE_BLOCKED_NETWORK");
        }
        return connect.apply(this, args);
      };
      syncBuiltinESMExports();
      globalThis.fetch = async () => {
        await fs.writeFile(process.env.SMOKE_VIOLATION, "blocked fetch");
        throw new Error("SMOKE_BLOCKED_NETWORK");
      };
      // The config parser correctly rejects port 0; assign 0 only at the owned
      // child socket so the kernel chooses a free port without a reserve race.
      const listen = net.Server.prototype.listen;
      net.Server.prototype.listen = function (options, ...args) {
        if (typeof options === "number") options = 0;
        else options = { ...options, port: 0, host: "127.0.0.1" };
        this.once("listening", () => {
          // Written to stdout, the stream startup logs use, so the smoke can order them.
          process.stdout.write("SMOKE_LISTENING\\n");
          process.send?.({ port: this.address().port });
        });
        return listen.call(this, options, ...args);
      };
      syncBuiltinESMExports();
      process.on("message", (message) => {
        if (message === "shutdown") {
          process.emit("SIGTERM", "SIGTERM");
          process.disconnect?.();
        }
      });
    `)

    env.SMOKE_VIOLATION = path.join(work, "network-violation")
    env.SMOKE_UPSTREAM_PORT = "0"
    const runPacked = (args, extraEnv = {}) => execute(
      process.execPath,
      ["--import", pathToFileURL(guard).href, entry, ...args],
      { cwd: installed, env: { ...env, ...extraEnv }, timeout: 10_000 },
    )
    const help = await runPacked(["--help"])
    assert.match(help.stdout, /USAGE/)
    assert.match(help.stdout, /copilot-relay/)

    // Prove packed `logs` resolves its own help and fails cleanly on a missing log without creating state.
    const app = path.join(home, ".copilot-relay")
    const logsHelp = await runPacked(["logs", "--help"])
    assert.equal(logsHelp.stderr, "")
    assert.match(logsHelp.stdout, /USAGE copilot-relay logs\b/)
    assert.doesNotMatch(logsHelp.stdout, /^COMMANDS\s*$/m)

    await assert.rejects(
      runPacked(["logs"]),
      (error) => {
        assert.equal(error.killed, false, `logs timed out: ${error.stderr}`)
        assert.equal(error.code, 1)
        assert.equal(error.stdout, "")
        assert.match(error.stderr, /No log file for today yet:.*copilot-relay\.\d{4}-\d{2}-\d{2}\.log/)
        assert.doesNotMatch(error.stderr, /Unknown command/i)
        return true
      },
    )
    await assert.rejects(fs.access(app), { code: "ENOENT" })

    // Prove packed `cache --timeline` aggregates weighted hourly buckets and keeps zero and unknown distinct.
    const timelineDay = "2025-03-04"
    const timelineLogs = path.join(app, "logs")
    const timelineFile = path.join(timelineLogs, `copilot-relay.${timelineDay}.log`)
    const timelineFixture = [
      `${timelineDay}T01:02:00.000Z info request_id=smoke-1 upstream_request_id=up-1 completion path=/v1/messages http_status=200 body=complete model=claude-opus-5-5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=100`,
      `${timelineDay}T01:55:00.000Z info request_id=smoke-2 upstream_request_id=up-2 completion path=/chat/completions http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=900 output_tokens=10 cache_read_input_tokens=0`,
      `${timelineDay}T02:15:00.000Z info request_id=smoke-3 upstream_request_id=up-3 completion path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=500 output_tokens=10 cache_read_input_tokens=0`,
      `${timelineDay}T03:20:00.000Z info request_id=smoke-4 upstream_request_id=up-4 completion path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=50 output_tokens=10`,
    ].join("\n") + "\n"
    await fs.mkdir(timelineLogs, { recursive: true })
    await fs.writeFile(timelineFile, timelineFixture)
    const timeline = await runPacked(["cache", "--timeline", "--since", timelineDay], { TZ: "UTC" })
    const timelineOutput = timeline.stdout.replace(/\r\n/g, "\n")
    assert.equal(timeline.stderr, "")
    assert.doesNotMatch(timelineOutput, /\u001b\[/)
    assert.match(timelineOutput, /timeline/i)
    assert.doesNotMatch(timelineOutput, /^\s*(?:MODEL|HOUR)\s+.*KNOWN\/ALL/m)
    const hour1 = timelineOutput.indexOf(`${timelineDay} 01:00`)
    const hour2 = timelineOutput.indexOf(`${timelineDay} 02:00`)
    const hour3 = timelineOutput.indexOf(`${timelineDay} 03:00`)
    assert.ok(hour1 !== -1 && hour2 > hour1 && hour3 > hour2, `expected ordered timeline hours:\n${timelineOutput}`)
    assert.match(timelineOutput.slice(hour1, hour2), /(?:^|\s)10\.00%(?:\s|$)/)
    assert.doesNotMatch(timelineOutput.slice(hour1, hour2), /(?:^|\s)50\.00%(?:\s|$)/)
    assert.match(timelineOutput.slice(hour2, hour3), /(?:^|\s)0\.00%(?:\s|$)/)
    const timelineEnd = timelineOutput.indexOf("\n\n", hour3)
    const hour3Section = timelineEnd === -1 ? timelineOutput.slice(hour3) : timelineOutput.slice(hour3, timelineEnd)
    assert.match(hour3Section, /\bunknown\b/i)
    assert.doesNotMatch(hour3Section, /\d+(?:\.\d+)?%/)
    assert.equal(await fs.readFile(timelineFile, "utf8"), timelineFixture)
    await fs.rm(app, { recursive: true, force: true })
    await assert.rejects(fs.access(env.SMOKE_VIOLATION), { code: "ENOENT" })

    const requests = []
    const inferenceModels = []
    upstream = createServer(async (request, response) => {
      let body = ""
      for await (const chunk of request) {
        body += chunk
      }

      const payload = body ? JSON.parse(body) : {}
      requests.push(`${request.method} ${request.url}`)
      if (typeof payload.model === "string") {
        inferenceModels.push(`${request.url} ${payload.model}`)
      }

      response.setHeader("content-type", "application/json")
      if (request.url === "/models") {
        response.end(JSON.stringify({
          // The live catalog's endpoint shapes: the default GPT model on Responses only, Opus on native
          // Messages and Chat Completions, so the packed relay picks each route from the catalog.
          // Different tokenizers make the packed relay load two of its bundled encoding files.
          data: [
            { id: "gpt-6.2-astra", tokenizer: "o200k_base", endpoints: ["/responses", "ws:/responses"] },
            { id: "claude-opus-5.5", tokenizer: "cl100k_base", endpoints: ["/v1/messages", "/chat/completions"] },
          ].map(({ id, tokenizer, endpoints }) => ({
            id,
            supported_endpoints: endpoints,
            capabilities: {
              type: "chat",
              tokenizer,
              limits: {
                max_context_window_tokens: 32768,
                max_prompt_tokens: 16384,
                max_output_tokens: 4096,
              },
            },
          })),
        }))
      } else if (request.method === "GET" && request.url === "/github/user") {
        // The relay's GitHub user lookup, sent here by the guard.
        response.end(JSON.stringify({ login: "offline-smoke" }))
      } else if (request.url === "/responses") {
        response.end(JSON.stringify({
          id: "resp_smoke",
          status: "completed",
          model: payload.model,
          output: [{
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "offline smoke" }],
          }],
          usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        }))
      } else if (request.url === "/v1/messages") {
        response.end(JSON.stringify({
          id: "msg_smoke",
          type: "message",
          role: "assistant",
          model: payload.model,
          content: [{ type: "text", text: "offline smoke" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 2 },
        }))
      } else if (request.url === "/chat/completions") {
        response.end(JSON.stringify({
          id: "chat_smoke",
          model: payload.model,
          choices: [{
            index: 0,
            message: { role: "assistant", content: "offline smoke" },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }))
      } else {
        response.statusCode = 500
        response.end("Unexpected smoke upstream path")
      }
    })

    await new Promise((resolve, reject) => {
      upstream.once("error", reject)
      upstream.listen(0, "127.0.0.1", resolve)
    })

    // Never the default relay port (4142), which a developer's live relay may be using.
    const upstreamPort = upstream.address().port
    assert.notEqual(upstreamPort, 4142)
    env.SMOKE_UPSTREAM_PORT = String(upstreamPort)

    // The guard moves every listener to port 0, so port 65535 is never bound; it
    // only has to pass config validation.
    await fs.mkdir(app)
    // The packed template is the starting config, as on a fresh install; only the settings an
    // offline run needs are replaced, so models retains the template's own defaults.
    const offline = {
      port: "65535",
      copilotBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      thinkEffort: "high",
      upstreamTimeoutSeconds: "5",
    }
    const template = await fs.readFile(path.join(installed, "config.default.yaml"), "utf8")
    assert.match(template, /^models:\r?\n  - gpt-6\.2-astra\r?\n  - claude-opus-5\.5(?:\r?\n|$)/m, "packed ordered defaults")
    assert.doesNotMatch(template, /^(?:gptModel|opusModel|claudeSetup|codexSetup):/m)
    const seeded = template.replace(/^([A-Za-z]+):.*$/gm, (line, key) => key in offline ? `${key}: ${offline[key]}` : line)
    for (const key of Object.keys(offline)) {
      assert.match(seeded, new RegExp(`^${key}: `, "m"), `the packed template has no ${key} line`)
    }

    await fs.writeFile(path.join(app, "config.yaml"), seeded)
    await fs.writeFile(path.join(app, "github_token"), "offline-github-fixture\n", { mode: 0o600 })
    await fs.writeFile(path.join(app, "copilot_token.json"), JSON.stringify({
      token: "offline-copilot-fixture",
      refreshedAt: Date.now(),
      refreshIn: 86400,
    }), { mode: 0o600 })

    child = fork(entry, ["start"], {
      cwd: installed,
      env,
      execArgv: ["--import", pathToFileURL(guard).href],
      silent: true,
    })

    let output = ""
    child.stdout.on("data", (chunk) => {
      output += chunk.toString()
    })
    child.stderr.on("data", (chunk) => {
      output += chunk.toString()
    })
    childExit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })))

    // The guard reports the kernel-chosen port over IPC once the relay listens.
    const port = await new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error("packaged server did not listen within 15s")),
        15_000,
      )
      child.once("error", (error) => {
        clearTimeout(deadline)
        reject(error)
      })
      child.once("exit", (code) => {
        clearTimeout(deadline)
        reject(new Error(`packaged server exited early (${code}): ${output}`))
      })
      child.once("message", (message) => {
        clearTimeout(deadline)
        resolve(message.port)
      })
    })

    assert.ok(Number.isInteger(port) && port > 0 && port !== 4142)
    const base = `http://127.0.0.1:${port}`
    const request = (route, init) => fetch(`${base}${route}`, { ...init, signal: AbortSignal.timeout(5000) })

    const health = await request("/healthz")
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { ok: true, version })

    assert.deepEqual(inferenceModels, ["/responses gpt-6.2-astra"], "only the first selected model is probed on start")
    const discovery = await request("/v1/models")
    assert.equal(discovery.status, 200)
    assert.deepEqual((await discovery.json()).data.map(({ id }) => id), ["gpt-6.2-astra", "claude-opus-5.5"])

    const beforeTokens = requests.length
    // Exact counts for text the two encodings split differently: a failed count answers 1, and a
    // damaged or wrong encoding table answers another number.
    for (const [model, expected] of [["gpt-6.2-astra", 31], ["claude-opus-5.5", 43]]) {
      const counted = await request("/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "Count these tokens offline: 敏捷的棕色狐狸 👩‍👩‍👧‍👦" }],
        }),
      })
      assert.equal(counted.status, 200)
      assert.deepEqual(await counted.json(), { input_tokens: expected }, model)
    }

    assert.equal(requests.length, beforeTokens, "token counting must remain local")

    for (const model of ["gpt-6.2-astra", "claude-opus-5.5"]) {
      const response = await request("/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: "offline fixture" }],
        }),
      })
      assert.equal(response.status, 200)
      assert.match(JSON.stringify(await response.json()), /offline smoke/)
    }

    // Exact selected IDs use their catalog endpoints under the shipped auto default.
    assert.deepEqual(inferenceModels, [
      "/responses gpt-6.2-astra", // Startup probe.
      "/responses gpt-6.2-astra", // Exact selected GPT ID.
      "/v1/messages claude-opus-5.5", // Exact selected ID.
    ])
    // The guard answers the GitHub user lookup only at the undici dispatcher, so this request
    // shows that the packed relay sends GitHub calls through it.
    assert.ok(requests.includes("GET /github/user"))

    // start loads the configured models' tokenizers before its server listens. The guard writes
    // SMOKE_LISTENING to stdout when the server listens, after every line logged before that;
    // logLevel: info in the config above makes the startup lines print. The GitHub user line
    // comes after the server listens.
    const settle = Date.now() + 5000
    while (
      !(output.includes("SMOKE_LISTENING") && output.includes("GitHub user:"))
      && Date.now() < settle
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    const startup = stripVTControlCharacters(output)
    const loaded = startup.indexOf("Tokenizers loaded: o200k_base, cl100k_base")
    assert.ok(
      loaded !== -1 && loaded < startup.indexOf("SMOKE_LISTENING"),
      `tokenizers must load before the server listens:\n${startup}`,
    )
    assert.match(startup, /GitHub user: offline-smoke/)

    assert.deepEqual(await clientSnapshot(), beforeStart, "start must leave all six client profiles untouched")
    await assert.rejects(fs.access(path.join(app, "codex-models.json")), { code: "ENOENT" })
    await assert.rejects(fs.access(env.SMOKE_VIOLATION), { code: "ENOENT" })
    assert.doesNotMatch(output, /offline-github-fixture|offline-copilot-fixture|SMOKE_BLOCKED_NETWORK/)
    console.log(`${name}@${version}: help, version, tokenizer, mocked server: ok`)
  }
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    // Asked over IPC because child.kill() on Windows terminates at once, without
    // the relay's SIGTERM handler; the guard raises SIGTERM inside the child.
    if (child.connected) {
      child.send("shutdown")
    }

    // Only the child this script forked can be terminated. No pid-file lookup,
    // global process scan, or installed stop/restart command is ever involved.
    const deadline = setTimeout(() => child.kill("SIGKILL"), 3000)
    await childExit
    clearTimeout(deadline)
  }

  if (upstream) {
    upstream.closeAllConnections()
    await new Promise((resolve) => upstream.close(resolve))
  }

  await fs.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

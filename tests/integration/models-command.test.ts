import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"

import { testHomeEnv } from "../fixtures/test-home.mjs"
import { displayWidth } from "../../src/lib/terminal"
import { replyJson, startFakeGitHub, unicodeTerminal, withoutProxyVariables } from "../fixtures/network"

const entry = new URL("../../src/main.ts", import.meta.url)
const networkFixture = new URL("../fixtures/network.ts", import.meta.url)
const cwd = fileURLToPath(new URL("../../", import.meta.url))
const oldToken = "old-private-token-sentinel"
const newToken = "new-private-token-sentinel"
const secretPath = "/private-gateway-sentinel"

async function fixture(
  t: TestContext,
  handle: (request: IncomingMessage, response: ServerResponse, attempt: number) => void,
  options: {
    timeout?: number;
    failRefresh?: boolean;
    expiredToken?: boolean;
    deep?: boolean;
    interrupt?: boolean;
    controlledProbeTimeout?: boolean;
    logLevel?: "info" | "debug";
    captureFailures?: boolean
    retentionDays?: number
    apiKey?: string;
    selectedId?: string;
    deviceAuth?: boolean
    // Runs the command as on a Windows console: which of stdout and stderr is a terminal.
    windowsTerminal?: { stdout: boolean; stderr: boolean }
    githubUserFails?: boolean
    claudeUpstreamApi?: "auto" | "messages" | "chat-completions"
  } = {},
) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-models-"))

  // The fake Copilot upstream records every request. run() sets notifyFirstProbe for the
  // interrupt and deadline tests, so the first probe POST can signal the child process.
  const requests: Array<{ method: string | undefined; url: string | undefined; authorization: string | undefined }> = []
  let notifyFirstProbe: (() => void) | undefined
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization })
    if (request.method === "POST") {
      notifyFirstProbe?.()
      notifyFirstProbe = undefined
    }

    handle(request, response, requests.length)
  })

  // GitHub, answered locally. The relay sends GitHub calls through its upstream dispatcher,
  // so the child redirects them here rather than replacing the global fetch. A GitHub call other
  // than the user lookup, the token exchange and, with deviceAuth, sign-in is recorded and fails
  // the run.
  const unexpectedGitHub: Array<string> = []
  const github = await startFakeGitHub((url, _request, response) => {
    if (url.href === "https://api.github.com/user") {
      replyJson(response, options.githubUserFails ? { message: "unavailable" } : { login: "test" }, options.githubUserFails ? 500 : 200)
    } else if (url.href === "https://api.github.com/copilot_internal/v2/token") {
      replyJson(response, { token: newToken, refresh_in: 86400 })
    } else if (options.deviceAuth && url.href === "https://github.com/login/device/code") {
      replyJson(response, {
        device_code: "DEVICE_PRIVATE",
        expires_in: 600,
        interval: 0,
        user_code: "FIXTURE-CODE",
        verification_uri: "https://github.com/login/device",
      })
    } else if (options.deviceAuth && url.href === "https://github.com/login/oauth/access_token") {
      replyJson(response, { access_token: "github-private-token-sentinel" })
    } else {
      unexpectedGitHub.push(url.href)
      replyJson(response, {}, 404)
    }
  })

  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await github.close()
    await fs.rm(home, { recursive: true, force: true })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert(address && typeof address === "object")

  // An isolated install: config points the CLI at the fake upstream, and Claude settings
  // hold a sentinel that run() checks is left unchanged.
  const appDir = path.join(home, ".copilot-relay")
  await fs.mkdir(appDir)
  await fs.mkdir(path.join(home, ".claude"))
  const settingsPath = path.join(home, ".claude", "settings.json")
  const settings = '{"env":{"UNCHANGED":"sentinel"}}\n'
  await fs.writeFile(settingsPath, settings)
  const originalConfig = [
    `copilotBaseUrl: http://127.0.0.1:${address.port}${secretPath}`,
    "models:",
    `  - ${options.selectedId ?? "missing-gpt-model"}`,
    "  - missing-opus-model",
    `logLevel: ${options.logLevel ?? "debug"}`,
    `port: ${address.port}`,
    ...(options.captureFailures === undefined ? [] : [`captureFailures: ${options.captureFailures}`]),
    ...(options.retentionDays === undefined ? [] : [`logRetentionDays: ${options.retentionDays}`]),
    `upstreamTimeoutSeconds: ${options.timeout ?? 3}`,
    ...(options.apiKey ? [`apiKey: ${options.apiKey}`] : []),
    ...(options.claudeUpstreamApi ? [`claudeUpstreamApi: ${options.claudeUpstreamApi}`] : []),
    "",
  ].join("\n")
  await fs.writeFile(path.join(appDir, "config.yaml"), originalConfig)
  await fs.writeFile(path.join(appDir, "github_token"), options.deviceAuth ? "\n" : "github-private-token-sentinel\n")
  await fs.writeFile(path.join(appDir, "copilot_token.json"), JSON.stringify({
    token: oldToken, refreshedAt: options.expiredToken ? 0 : Date.now(), refreshIn: 86400,
  }))

  const run = async (args = ["models"], env: NodeJS.ProcessEnv = {}) => {
    // GitHub calls go to the stand-in above. Any other connection off this machine, and any call
    // through the global fetch, throws UNEXPECTED_NETWORK_ACCESS, which the checks below must never
    // see. failRefresh fails the token exchange without a response, as a dropped connection would.
    const failExchange = options.failRefresh
      ? `, (url) => url.pathname === "/copilot_internal/v2/token" ? new Error("auth-private-error-sentinel") : undefined`
      : ""
    const script = `
      const network = await import(${JSON.stringify(networkFixture.href)});
      network.redirectGitHubTo(${JSON.stringify(github.origin)}${failExchange});
      network.refuseExternalConnections();
      globalThis.fetch = async () => {
        throw new Error("UNEXPECTED_NETWORK_ACCESS");
      };
      ${options.windowsTerminal ? `
        Object.defineProperty(process, "platform", { value: "win32" });
        process.stdout.isTTY = ${options.windowsTerminal.stdout};
        process.stderr.isTTY = ${options.windowsTerminal.stderr};
      ` : ''}
      ${options.interrupt ? `
        process.stdin.once("data", () => {
          if (!process.emit("SIGINT")) throw new Error("PROBE_INTERRUPT_HANDLER_NOT_READY");
          console.log("PROBE_INTERRUPT_DELIVERED");
          process.stdin.pause();
        });
      ` : ''}
      ${options.controlledProbeTimeout ? `
        // Each probe arms its own upstream deadline with setTimeout. The 10-second ones are held
        // here and fired on cue; a real, unref'd timer stands in so clearTimeout still works.
        const timeout = globalThis.setTimeout;
        const probes = [];
        globalThis.setTimeout = (callback, ms, ...rest) => {
          if (ms !== 10000) return timeout(callback, ms, ...rest);
          probes.push({ fire: () => callback(...rest), fired: false });
          return timeout(() => {}, ms).unref();
        };
        process.stdin.once("data", () => {
          if (probes.length !== 1) throw new Error("PROBE_DEADLINE_NOT_READY");
          probes[0].fired = true;
          probes[0].fire();
          console.log("PROBE_DEADLINE_DELIVERED");
          process.stdin.pause();
        });
      ` : ''}
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(entry))}, ...${JSON.stringify(args)}];
      try {
        await import(${JSON.stringify(entry.href)});
        ${options.controlledProbeTimeout ? `
          if (probes.length !== 2 || !probes[0].fired || probes[1].fired) {
            throw new Error("PROBE_DEADLINES_NOT_INDEPENDENT");
          }
          console.log("PROBE_DEADLINES_INDEPENDENT");
        ` : ''}
      } finally {
        ${options.controlledProbeTimeout ? 'globalThis.setTimeout = timeout;' : ''}
      }
    `
    const result = await new Promise<{ code: number; rawStdout: string; stdout: string; stderr: string; output: string }>((resolve, reject) => {
      const child = execFile(process.execPath, [
        "--import", "tsx", "--input-type=module", "--eval", script,
      ], {
        cwd, timeout: 15_000,
        env: { ...withoutProxyVariables(process.env), NO_COLOR: "1", ...unicodeTerminal, ...env, ...testHomeEnv(home) },
      }, (error, stdout, stderr) => {
        const code = error ? error.code : 0
        if (error?.killed || typeof code !== "number") {
          reject(error ?? new Error("Missing CLI exit code"))
          return
        }

        resolve({ code, rawStdout: stdout, stdout: stripVTControlCharacters(stdout), stderr: stripVTControlCharacters(stderr), output: stripVTControlCharacters(stdout + stderr) })
      })
      if (options.interrupt || options.controlledProbeTimeout) {
        notifyFirstProbe = () => child.stdin!.end("probe-started\n")
      } else {
        child.stdin?.end()
      }
    })

    // Every run: no secret in output or logs, no relay started or pid file left, Claude settings
    // and configured models unchanged, and upstream reached only at /models or the probe endpoints.
    const logFiles = await fs.readdir(path.join(appDir, "logs")).catch(() => [])
    const logs = (await Promise.all(logFiles.map((name) => fs.readFile(path.join(appDir, "logs", name), "utf8")))).join("\n")
    assert.doesNotMatch(result.output + logs, /old-private-token-sentinel|new-private-token-sentinel|github-private-token-sentinel|private-gateway-sentinel|auth-private-error-sentinel|payload-private-sentinel|UNEXPECTED_NETWORK_ACCESS/)
    // The relay's apiKey is never printed or logged, whichever string it reached the command in,
    // even split by a character a terminal does not show.
    if (options.apiKey) {
      const visible = (result.output + logs).replace(/[\x80-\x9f]|\p{Cf}|\p{Zl}|\p{Zp}/gu, "")
      assert.ok(!visible.includes(options.apiKey), "the relay apiKey reached the output or logs")
    }

    assert.doesNotMatch(result.output, /Running upstream preflight|copilot-relay listening/)
    assert.deepEqual(unexpectedGitHub.splice(0), [], "unexpected GitHub call")
    assert.equal(await fs.readFile(settingsPath, "utf8"), settings)
    await assert.rejects(fs.stat(path.join(appDir, "copilot-relay.pid")), { code: "ENOENT" })
    const config = await fs.readFile(path.join(appDir, "config.yaml"), "utf8")
    if (args[0] === "auth") {
      // Explicit authentication materializes missing relay defaults but preserves the user's keys.
      assert.ok(config.startsWith(originalConfig))
    } else {
      assert.equal(config, originalConfig, "listing, searching and probes must not materialize defaults")
    }

    for (const request of requests) {
      if (request.method === "GET" || !options.deep) {
        assert.equal(request.method, "GET")
        assert.equal(request.url, `${secretPath}/models`)
      } else {
        assert.equal(request.method, "POST")
        assert.ok([`${secretPath}/responses`, `${secretPath}/chat/completions`].includes(request.url!))
      }
    }

    return { ...result, logs }
  }

  return { run, requests, server, home }
}

const respond = (response: ServerResponse, payload: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(payload))
}

test("models help is registered without upstream access in CI rendering", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, { data: [] }))
  const env = { CI: "true", FORCE_COLOR: "0" }

  const help = await harness.run(["--help"], env)

  assert.equal(help.code, 0)
  assert.match(help.stdout, /^\s*`?models`?\s+List upstream models;.*$/mi)

  const commandHelp = await harness.run(["models", "--help"], env)

  assert.equal(commandHelp.code, 0)
  assert.match(commandHelp.stdout, /upstream/i)
  assert.match(commandHelp.stdout, /--deep/)
  assert.match(commandHelp.stdout, /\[SEARCH\]/)
  assert.equal(harness.requests.length, 0)
})

test("models lists the fresh full catalog with sorted exact IDs, independent of configured models", async (t) => {
  let catalog: unknown = { data: [
    { id: "z-chat" }, { id: "a-embedding" }, { id: "gpt-example" },
    { id: "gpt-example" }, null, {}, { id: 7 }, { id: "" },
    { id: "b-no-limits", capabilities: { limits: "invalid" } },
  ] }
  const harness = await fixture(t, (_request, response) => respond(response, catalog))

  const result = await harness.run()

  assert.equal(result.code, 0)
  assert.match(result.stdout, /^Copilot chat models · 4 of 4\n\n {2}MODEL +COST +CONTEXT\n {2}a-embedding +– +–\n {2}b-no-limits +– +–\n {2}gpt-example +– +–\n {2}z-chat +– +–\n/m)
  assert.match(result.stdout, /not verified/i)

  // Configured IDs appear only in the config guide after the list, flagged when not advertised.
  const [listing, guide] = result.stdout.split("Warning: ")

  assert.doesNotMatch(listing, /\[1m\]|missing-gpt-model|missing-opus-model/)
  assert.match(guide, /missing-gpt-model is not advertised by upstream/)
  assert.deepEqual(harness.requests.map((request) => request.authorization), [`Bearer ${oldToken}`])

  // A second run must fetch the catalog again rather than reuse the first listing.
  catalog = { data: [{ id: "newly-advertised" }] }
  const fresh = await harness.run()

  assert.equal(fresh.code, 0)
  assert.match(fresh.stdout, /^Copilot chat models · 1 of 1\n\n {2}MODEL +COST +CONTEXT\n {2}newly-advertised +– +–\n/m)
  assert.doesNotMatch(fresh.stdout, /a-embedding|z-chat/)
  assert.equal(harness.requests.length, 2)
})

test("models sanitizes terminal controls and redacts sensitive URLs in upstream IDs and names", async (t) => {
  const harness = await fixture(t, (request, response) => respond(response, { data: [
    { id: "a-\u001b[2K\u001b[1Aexample\r\nforged-row" },
    { id: "b-named", name: "Evil\u001b[31m\r\nName" },
    { id: `http://${request.headers.host}${secretPath}/model` },
    // A long name holding a sensitive URL: it prints whole under its row, with the path redacted.
    { id: "c-long-name", name: `${"n".repeat(110)}http://${request.headers.host}${secretPath}/model` },
  ] }))

  const result = await harness.run()

  assert.equal(result.code, 0)
  const listing = result.rawStdout.slice(result.rawStdout.indexOf("Copilot chat models"))
  assert.doesNotMatch(listing, /\u001b|\r/)
  assert.ok(!listing.includes(secretPath.slice(0, 6)), listing)
  assert.match(listing, /^ {2}a-exampleforged-row +– +–$/m)
  assert.match(listing, /^ {2}b-named +EvilName +– +–$/m)
  assert.match(listing, /^ {2}c-long-name +– +–\n {4}n{110}http:\/\/127\.0\.0\.1:\d+\[redacted\]$/m)
  assert.match(listing, /http:\/\/127\.0\.0\.1:\d+\[redacted\]/)
})

test("models shows a display name whole once its terminal controls are removed", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, { data: [
    { id: "b-named", name: "Evil\u001b[31m\r\nName" },
  ] }))

  const result = await harness.run()

  assert.equal(result.code, 0)
  const listing = result.rawStdout.slice(result.rawStdout.indexOf("Copilot chat models"))
  assert.doesNotMatch(listing, /\u001b|\r/)
  assert.match(listing, /^ {2}MODEL +NAME +COST +CONTEXT$/m)
  assert.match(listing, /^ {2}b-named {2}EvilName +– +–$/m)
})

// Why: models registered the apiKey but printed through the URL scrub alone, so a key
// in a selected ID, a catalog ID, a display name or a search reached the console. A display name was
// also shortened to 80 characters before any scrub, which could cut a key in two.
test("models never prints the relay apiKey from a selected ID, a catalog ID, a display name or a search", async (t) => {
  const relayKey = "relay-fixture-key-0001"
  let catalog: unknown = { data: [{ id: "gpt-6-astra" }] }
  const harness = await fixture(t, (_request, response) => respond(response, catalog), {
    apiKey: relayKey,
    selectedId: relayKey,
  })

  // The default holds the key and upstream does not advertise it: check its warning.
  const unadvertised = await harness.run()

  assert.equal(unadvertised.code, 0, unadvertised.output)
  assert.match(unadvertised.stdout, /Warning: \[redacted\] is not advertised by upstream\./)

  // The key as a catalog ID, inside a display name, and ending a name too long to show whole.
  catalog = { data: [
    { id: relayKey },
    { id: "named-model", name: `Leaked ${relayKey} name` },
    { id: "long-named-model", name: `${"x".repeat(110)}${relayKey}` },
  ] }
  const advertised = await harness.run()

  assert.equal(advertised.code, 0, advertised.output)
  // Names print whole, in the column or under the row, and the key in them is redacted whole.
  assert.match(advertised.stdout, /^ {2}long-named-model +– +–\n {4}x{110}\[redacted\]\n {2}named-model +Leaked \[redacted\] name +– +–\n {2}\[redacted\] +– +– {2}◀ 1 default$/m)
  assert.doesNotMatch(advertised.output, /relay-fixture/)

  // A search for the key itself.
  const searched = await harness.run(["models", relayKey])

  assert.equal(searched.code, 1, searched.output)
  assert.match(searched.stdout, /No upstream model matches "\[redacted\]"\./)
  assert.doesNotMatch(searched.output, /relay-fixture/)
})

// Why: printable removed ANSI, C0 and DEL only, so a key split by U+200B or by a
// C1 control such as U+0085 passed it and the final scrub unchanged, readable on screen and
// recoverable from copied output.
for (const [name, mark] of [["U+200B", "\u200b"], ["U+0085", "\u0085"]] as const) {
  test(`models never prints the relay apiKey split by ${name}`, async (t) => {
    const relayKey = "relay-fixture-key-0001"
    const split = `relay-${mark}fixture-key-0001`
    const harness = await fixture(t, (_request, response) => respond(response, { data: [
      { id: "named-model", name: `Leaked ${split} name` },
    ] }), { apiKey: relayKey, selectedId: relayKey })

    // The safe listing strips the control before scrubbing the name. The config parser rejects
    // control-bearing IDs outright, before authentication or any catalog request.
    const invalid = await fixture(t, (_req, res) => respond(res, { data: [] }), { apiKey: relayKey, selectedId: split })
    const rejected = await invalid.run()
    assert.equal(rejected.code, 1, rejected.output)
    assert.equal(invalid.requests.length, 0)

    const listed = await harness.run()

    assert.equal(listed.code, 0, listed.output)
    assert.match(listed.stdout, /^ {2}named-model {2}Leaked \[redacted\] name +– +–$/m)
    assert.match(listed.stdout, /Warning: \[redacted\] is not advertised/m)

    // In a search.
    const searched = await harness.run(["models", split])

    assert.equal(searched.code, 1, searched.output)
    assert.match(searched.stdout, /No upstream model matches "\[redacted\]"\./)
  })
}

test("models shows display names, marks IDs that cannot be configured, and points to the selector", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, { data: [
    { id: "gpt-6-astra", name: "GPT-6 Astra", supported_endpoints: ["/responses"], capabilities: { type: "chat" } },
    { id: "text-embedding-ada-002", name: "Embedding V2 Ada", capabilities: { type: "embeddings" } },
    { id: "unnamed-chat", name: 7 },
  ] }))

  const result = await harness.run()

  assert.equal(result.code, 0, result.output)
  assert.match(result.stdout, /^Copilot chat models · 2 of 3\n\n {2}MODEL +NAME +COST +CONTEXT\n {2}gpt-6-astra +GPT-6 Astra +– +–\n {2}unnamed-chat +– +–\n\n1 model that is not a chat model is hidden: copilot-relay models --all$/m)
  assert.match(result.stdout, /Warning: missing-gpt-model is not advertised by upstream\./)
  assert.match(result.stdout, /Warning: missing-opus-model is not advertised by upstream\./)
  assert.match(result.stdout, /copilot-relay models select/)
  assert.doesNotMatch(result.stdout, /gptModel|opusModel/)
  assert.equal(harness.requests.length, 1)
})

test("models hides non-chat models from the plain listing, shows them with --all, and keeps stdout for the answer", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, { data: [
    { id: "gpt-6-astra", name: "GPT-6 Astra", supported_endpoints: ["/responses"], capabilities: { type: "chat", limits: { max_context_window_tokens: 1050000, max_prompt_tokens: 1050000, max_output_tokens: 128000 } } },
    { id: "text-embedding-ada-002", name: "Embedding V2 Ada", capabilities: { type: "embeddings" } },
  ] }))

  const plain = await harness.run()

  assert.equal(plain.code, 0, plain.output)
  assert.match(plain.stdout, /^Copilot chat models · 1 of 2$/m)
  assert.match(plain.stdout, /^ {2}MODEL +NAME +COST +CONTEXT$/m)
  assert.match(plain.stdout, /^ {2}gpt-6-astra {2}GPT-6 Astra +– +1\.1M \[1m\]$/m)
  assert.doesNotMatch(plain.stdout, /text-embedding-ada-002/)
  assert.match(plain.stdout, /^1 model that is not a chat model is hidden: copilot-relay models --all$/m)
  // Token-cache notices are diagnostics, so stdout holds only the answer.
  assert.doesNotMatch(plain.stdout, /Using cached|Next Copilot token refresh/)
  // The token files are named from ~, as the wiki's log samples show them.
  assert.match(plain.stderr, /Using cached GitHub token at ~[\\/]\.copilot-relay[\\/]github_token$/m)
  assert.match(plain.stderr, /Using cached Copilot token at ~[\\/]\.copilot-relay[\\/]copilot_token\.json$/m)

  const all = await harness.run(["models", "--all"])

  assert.equal(all.code, 0, all.output)
  assert.match(all.stdout, /^Copilot models · 2$/m)
  assert.match(all.stdout, /^ {2}text-embedding-ada-002 +Embedding V2 Ada +– +– {2}! not a chat model$/m)
  assert.match(all.stdout, /^! marks a model that cannot be selected\.$/m)
  // The test's home is a long temporary path; under a real home the config line reads from ~.
  for (const line of all.stdout.split("\n").filter((text) => !text.startsWith("Config file:"))) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)}: ${line}`)
  }

  assert.doesNotMatch(all.stdout, /hidden/)

  // An explicit search still finds a non-chat model and explains why it cannot be configured.
  const searched = await harness.run(["models", "ada"])

  assert.equal(searched.code, 0, searched.output)
  assert.match(searched.stdout, /^Upstream models matching "ada" \(1\):$/m)
  assert.match(searched.stdout, /text-embedding-ada-002 .*! not a chat model/)
  assert.match(searched.stdout, /^! marks a model that cannot be selected\.$/m)

  // Forced color reaches stdout, NO_COLOR removes it.
  const colored = await harness.run(["models", "--all"], { NO_COLOR: undefined, FORCE_COLOR: "1" })
  assert.match(colored.rawStdout, /\u001b\[33m/)
  assert.doesNotMatch(all.rawStdout, /\u001b/)

  // Hints lead to bold commands. Compatibility and billing caveats remain ordinary readable text.
  const listed = await harness.run(["models"], { NO_COLOR: undefined, FORCE_COLOR: "1" })
  assert.equal(stripVTControlCharacters(listed.rawStdout), plain.rawStdout)
  assert.match(listed.rawStdout, /\u001b\[1mcopilot-relay models --all\u001b\[22m$/m)
  assert.match(listed.rawStdout, /^Inference, tool, and effort compatibility are not verified by this listing\.$/m)
  assert.match(listed.rawStdout, /^\u001b\[3mTest one with \u001b\[23m\u001b\[1mcopilot-relay models --deep --model <id>\u001b\[22m$/m)
  assert.match(listed.rawStdout, /^\(a real request, so it consumes Copilot usage\)\.$/m)
  assert.match(listed.rawStdout, /\u001b\[1mcopilot-relay models select\u001b\[22m\.$/m)

  // A search heading is bold, whether it finds the model or only the closest IDs.
  const found = await harness.run(["models", "ada"], { NO_COLOR: undefined, FORCE_COLOR: "1" })
  assert.match(found.rawStdout, /^\u001b\[1mUpstream models matching\u001b\[22m "ada" \(1\):$/m)
  const closest = await harness.run(["models", "gpt6-astraa"], { NO_COLOR: undefined, FORCE_COLOR: "1" })
  assert.match(closest.rawStdout, /^No upstream model matches "gpt6-astraa"\. \u001b\[1mClosest IDs\u001b\[22m \(\d+\):$/m)
})

test("a search term and its hint never print a registered sensitive URL", async (t) => {
  let origin = ""
  const harness = await fixture(t, (request, response) => {
    origin = `http://${request.headers.host}`
    respond(response, { data: [{ id: "gpt-6-astra" }] })
  })
  await harness.run()

  // The search term holds a URL on the configured Copilot origin: the heading echoes it scrubbed.
  const result = await harness.run(["models", `${origin}${secretPath}/x`])

  assert.match(result.stdout, /No upstream model matches "http:\/\/127\.0\.0\.1:\d+\[redacted\]"/)
})

test("a search never matches the marker that hides a URL in a display name, and still matches the rest", async (t) => {
  const harness = await fixture(t, (request, response) => respond(response, { data: [
    { id: "mock-model", name: `Example model http://${request.headers.host}${secretPath}/mock-tenant` },
  ] }))

  const marker = await harness.run(["models", "redacted"])
  const named = await harness.run(["models", "example model"])

  assert.equal(marker.code, 1)
  assert.match(marker.stdout, /No upstream model matches "redacted"/)
  // The rest of the name is still searched, and the URL is still hidden in what is printed.
  assert.equal(named.code, 0)
  assert.match(named.stdout, /^ {2}mock-model\b/m)
  assert.ok(!named.stdout.includes(secretPath.slice(0, 6)), named.stdout)
})

test("a search never matches a cut marker, text joined across a redacted span, or a hidden ID suffix", async (t) => {
  const relayKey = "relay-fixture-key-0001"
  const harness = await fixture(t, (request, response) => respond(response, { data: [
    { id: "long-key-model", name: `${"a".repeat(72)}${relayKey}` },
    { id: "joined-model", name: `prefix-${relayKey}-suffix` },
    { id: `http://${request.headers.host}${secretPath}/model` },
  ] }), { apiKey: relayKey })

  for (const search of ["reda", "redacted", "prefixsuffix", "private gateway sentinel", relayKey]) {
    const result = await harness.run(["models", search])

    assert.equal(result.code, 1, `${search}: ${result.stdout}`)
    assert.ok(!result.stdout.includes("long-key-model"), `${search}: ${result.stdout}`)
    // The heading echoes the search itself, but never the hidden path.
    assert.ok(!result.output.includes(secretPath), `${search}: ${result.output}`)
  }

  // Each side of a redacted span is still searched on its own.
  const prefix = await harness.run(["models", "prefix"])

  assert.equal(prefix.code, 0, prefix.stdout)
  assert.match(prefix.stdout, /^ {2}joined-model\b/m)
})

test("models search identifies one match and suggests the closest IDs for none", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, { data: [
    { id: "claude-opus-5.5", name: "Claude Opus 5.5" },
    { id: "gpt-5.6-sol-fast", name: "GPT-5.6 Sol Fast (Internal only)" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  ] }))

  // Unquoted words form one search.
  const single = await harness.run(["models", "sol", "fast"])

  assert.equal(single.code, 0, single.output)
  assert.match(single.stdout, /^Upstream models matching "sol fast" \(1\):\n\n {2}MODEL +NAME +COST +CONTEXT\n {2}gpt-5\.6-sol-fast {2}GPT-5\.6 Sol Fast \(Internal only\) +– +–$/m)
  assert.match(single.stdout, /copilot-relay models select/)
  assert.match(single.stdout, /copilot-relay models --deep --model gpt-5\.6-sol-fast/)

  const opus = await harness.run(["models", "Claude Opus 5.5"])

  assert.equal(opus.code, 0, opus.output)
  assert.match(opus.stdout, /copilot-relay models select/)

  // The catalog has no gpt-6 fast model; the closest IDs show what it does have.
  const none = await harness.run(["models", "gpt6-fast"])

  assert.equal(none.code, 1)
  assert.match(none.stdout, /^No upstream model matches "gpt6-fast"\. Closest IDs \(3\):\n\n {2}MODEL +NAME +COST +CONTEXT\n {2}gpt-5\.6-sol-fast {2}GPT-5\.6 Sol Fast \(Internal only\) +– +–\n {2}gpt-6-astra +GPT-6 Astra +– +–\n {2}gpt-6\.1-sol +GPT-6\.1 Sol +– +–$/m)
  assert.match(none.stdout, /copilot-relay models select/)

  // With nothing close, the hint names --all, since the plain listing hides non-chat models.
  const nothing = await harness.run(["models", "unrelated-word"])

  assert.equal(nothing.code, 1)
  assert.match(nothing.stdout, /^No upstream model matches "unrelated-word"\.\nList them all with copilot-relay models --all\.$/m)
  for (const line of nothing.stdout.split("\n")) {
    assert.ok(line.length <= 80, `${line.length} columns: ${line}`)
  }

  assert.equal(harness.requests.length, 4)
})

test("models rejects a search with --deep or without letters or digits before any request", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, deepCatalog), { deep: true })

  const deep = await harness.run(["models", "fast", "--deep"])

  assert.equal(deep.code, 1)
  assert.match(deep.output, /A search lists models; check one with copilot-relay models --deep --model <id>\./)

  const empty = await harness.run(["models", "."])

  assert.equal(empty.code, 1)
  assert.match(empty.output, /A search needs at least one letter or digit\./)
  assert.equal(harness.requests.length, 0)

  // An unknown exact ID points to the search.
  const unknown = await harness.run(["models", "--deep", "--model", "gpt6-fast"])

  assert.equal(unknown.code, 1)
  assert.match(unknown.output, /Selected model is not advertised by upstream: Find the exact ID with copilot-relay models <search>\./)
})

test("only a literal leading select opens selection help, not a later search word", async (t) => {
  const harness = await fixture(t, (_request, res) => respond(res, { data: [{ id: "some-select" }] }))
  const help = await harness.run(["models", "select", "--help"])
  assert.match(help.stdout, /USAGE copilot-relay models select/)
  assert.match(help.stdout, /--apply/)
  assert.equal(harness.requests.length, 0)

  const search = await harness.run(["models", "some", "select"])
  assert.equal(search.code, 0, search.output)
  assert.match(search.stdout, /models matching "some select"/)
  assert.equal(harness.requests.length, 1)
})

test("models reports an empty catalog successfully", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, { data: [] }))

  const result = await harness.run()

  assert.equal(result.code, 0)
  assert.match(result.stdout, /No models advertised by upstream/)
})

for (const payload of [{ models: [] }, { data: null }, { data: "payload-private-sentinel" }]) {
  test(`models rejects a malformed catalog: ${JSON.stringify(payload)}`, async (t) => {
    const harness = await fixture(t, (_request, response) => respond(response, payload))

    const result = await harness.run()

    assert.equal(result.code, 1)
    assert.match(result.output, /Could not fetch upstream model catalog/)
    assert.doesNotMatch(result.stdout, /Copilot chat models|No models advertised/)
  })
}

test("models rejects invalid JSON without leaking the response body", async (t) => {
  const harness = await fixture(t, (_request, response) => response.end("payload-private-sentinel invalid JSON"))

  const result = await harness.run()

  assert.equal(result.code, 1)
  assert.match(result.output, /Could not fetch upstream model catalog/)
})

for (const status of [403, 503, 504]) {
  test(`models reports genuine HTTP ${status} without response-body disclosure`, async (t) => {
    const harness = await fixture(t, (_request, response) => respond(response, { error: "payload-private-sentinel" }, status))

    const result = await harness.run()

    assert.equal(result.code, 1)
    assert.match(result.output, new RegExp(`Could not fetch upstream model catalog: HTTP ${status}`))
    assert.doesNotMatch(result.output, /request timed out/)
    assert.equal(harness.requests.length, status >= 500 ? 2 : 1)
  })
}

test("models distinguishes a local deadline from an upstream HTTP 504", async (t) => {
  // The fake upstream never answers, so the CLI's own 1-second deadline fires.
  const harness = await fixture(t, () => {}, { timeout: 1 })

  const result = await harness.run()

  assert.equal(result.code, 1)
  assert.match(result.output, /Could not fetch upstream model catalog: request timed out/)
  assert.doesNotMatch(result.output, /HTTP 504/)
})

test("models returns a nonzero exit on connection failure", async (t) => {
  const harness = await fixture(t, () => {})
  await new Promise<void>((resolve) => harness.server.close(() => resolve()))

  const result = await harness.run()

  assert.equal(result.code, 1)
  assert.match(result.output, /Could not fetch upstream model catalog/)
})

test("models reuses bounded rejected-token recovery", async (t) => {
  // Reject the first catalog request; the retry carries the refreshed token.
  const harness = await fixture(t, (_request, response, attempt) => {
    respond(response, attempt === 1 ? {} : { data: [{ id: "recovered-model" }] }, attempt === 1 ? 401 : 200)
  })

  const result = await harness.run()

  assert.equal(result.code, 0)
  assert.match(result.stdout, /recovered-model/)
  assert.deepEqual(harness.requests.map((request) => request.authorization), [`Bearer ${oldToken}`, `Bearer ${newToken}`])
})

test("models fails safely when rejected-token recovery fails", async (t) => {
  const harness = await fixture(t, (_request, response) => respond(response, {}, 401), { failRefresh: true })

  const result = await harness.run()

  assert.equal(result.code, 1)
  assert.match(result.output, /Could not fetch upstream model catalog/)
  assert.equal(harness.requests.length, 1)
})

const deepCatalog = { data: [
  {
    id: "gpt-6-astra",
    supported_endpoints: ["/responses"],
    capabilities: {
      type: "chat",
      supports: { reasoning_effort: ["max", "low"] },
      limits: { max_context_window_tokens: 10000, max_prompt_tokens: 8000, max_output_tokens: 2000 }
    }
  },
  {
    id: "claude-opus-5.5",
    supported_endpoints: ["/chat/completions"],
    capabilities: { type: "chat", supports: { reasoning_effort: ["low", "max"] } }
  },
] }

async function requestBody(request: IncomingMessage): Promise<Record<string, any>> {
  let raw = ""
  for await (const chunk of request) {
    raw += chunk
  }

  return JSON.parse(raw)
}

// Answer in the request's protocol: Responses bodies carry `input`, Chat bodies carry `messages`.
const probeReply = (body: Record<string, any>, overrides: Record<string, unknown> = {}) => body.input !== undefined ? {
  id: "resp_probe", created_at: 1, model: body.model, status: "completed",
  output: [{ type: "message", content: [{ type: "output_text", text: "PRIVATE_PROBE_ANSWER" }] }],
  usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 }, ...overrides,
} : {
  id: "chat_probe", created: 1, model: body.model,
  choices: [{ index: 0, message: { role: "assistant", content: "PRIVATE_PROBE_ANSWER" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }, ...overrides,
}

test("models deep tests exact IDs through the isolated pipeline and prints a structured summary", async (t) => {
  const sent: Array<Record<string, any>> = []
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, deepCatalog)
      }

      const body = await requestBody(req)
      sent.push(body)
      respond(res, probeReply(body))
    },
    { deep: true }
  )

  const result = await harness.run(["models", "--deep"])

  assert.equal(result.code, 0)
  assert.match(result.stdout, /isolated relay pipeline/i)
  assert.match(result.stdout, /not running-daemon health/i)
  assert.match(result.stdout, /MODEL\s+STATUS\s+TIME\s+RESULT/)
  assert.match(result.stdout, /Summary: 2 passed/)
  assert.doesNotMatch(result.stdout, /0 failed|SENT\/REPORTED|Using cached|Next Copilot token refresh|send upstream|return from upstream/)
  assert.doesNotMatch(result.rawStdout, /\u001b/)
  for (const model of ["claude-opus-5.5", "gpt-6-astra"]) {
    assert.equal(result.stdout.split(model).length - 1, 1)
  }

  assert.doesNotMatch(result.output, /PRIVATE_PROBE_ANSWER/)
  assert.match(result.logs, /Using cached/)
  assert.match(result.logs, /GET \/models/)
  assert.deepEqual(sent.map((body) => body.model), ["claude-opus-5.5", "gpt-6-astra"])
  assert.equal(sent[0]?.reasoning_effort, "low")
  assert.equal(sent[1]?.reasoning.effort, "low")
  assert.equal(sent[1]?.max_output_tokens, 2000)
  assert(sent.every((body) => !body.tools))
})

// Synthetic single-endpoint catalogs for the reported route-skipped IDs plus an unseen one.
const routeSkippedModels = [
  "gpt-5.3-codex",
  "gpt-5.4-mini",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "grok-4.5",
  "grok-4.6",
  "grok-4.7",
  "mai-code-1.1-flash",
  "future-chat-model",
]

for (const endpoint of ["/chat/completions", "/responses"]) {
  test(`deep CLI selects advertised ${endpoint} for skipped and future model IDs`, async (t) => {
    const sent: string[] = []
    const catalog = {
      data: routeSkippedModels.map((id) => ({
        id,
        supported_endpoints: [endpoint],
        capabilities: { type: "chat", supports: { reasoning_effort: ["low"] } },
      })),
    }

    const harness = await fixture(
      t,
      async (req, res) => {
        if (req.method === "GET") {
          return respond(res, catalog)
        }

        const body = await requestBody(req)
        sent.push(body.model)
        assert.equal(req.url, `${secretPath}${endpoint}`)
        respond(res, probeReply(body))
      },
      { deep: true, logLevel: "info" }
    )

    const result = await harness.run(["models", "--deep", "--details"])

    assert.equal(result.code, 0, result.output)
    assert.deepEqual(sent, [...routeSkippedModels].sort())
    assert.match(result.stdout, /Summary: 10 passed/)
    assert.match(result.stdout, /route_source=catalog/)
    assert.doesNotMatch(result.stdout, /SKIPPED|Unsupported route/)
    assert.equal(harness.requests.filter((request) => request.method === "POST").length, routeSkippedModels.length)
  })
}

// Copilot also signals no effort support by leaving reasoning_effort out of supports.
for (const supports of [{ reasoning_effort: false }, { reasoning_effort: [] }, { streaming: true, tool_calls: true }]) {
  test(`deep CLI omits effort for non-reasoning supports ${JSON.stringify(supports)}`, async (t) => {
    const catalog = {
      data: [{
        id: "plain-chat",
        supported_endpoints: ["/chat/completions"],
        capabilities: { type: "chat", supports },
      }],
    }

    const harness = await fixture(
      t,
      async (req, res) => {
        if (req.method === "GET") {
          return respond(res, catalog)
        }

        const body = await requestBody(req)
        assert.equal(body.reasoning_effort, undefined)
        respond(res, probeReply(body))
      },
      { deep: true, logLevel: "info" }
    )

    const result = await harness.run(["models", "--deep", "--details"])

    assert.equal(result.code, 0, result.output)
    assert.match(result.stdout, /effort=omitted/)
    assert.match(result.stdout, /Summary: 1 passed/)

    // An explicit override is a user request the model cannot honor, so it is skipped unsent.
    const explicit = await harness.run(["models", "--deep", "--effort", "none"])

    assert.equal(explicit.code, 2)
    assert.match(explicit.stdout, /Unsupported effort/)
    assert.equal(harness.requests.filter((request) => request.method === "POST").length, 1)
  })
}

// gpt-6.1-sol advertises none but rejects it with HTTP 400 invalid_request_body, and the
// relay never sends none on its own, so the implicit probe uses the lowest real tier instead.
test("deep CLI probes the lowest advertised tier above none, and none only when it is the sole tier", async (t) => {
  const catalog = {
    data: [
      {
        id: "none-and-low",
        supported_endpoints: ["/responses"],
        capabilities: { type: "chat", supports: { reasoning_effort: ["none", "low", "medium"] } },
      },
      {
        id: "none-only",
        supported_endpoints: ["/responses"],
        capabilities: { type: "chat", supports: { reasoning_effort: ["none"] } },
      },
    ],
  }
  // Each probe takes its place in arrival order before its body is read, so a run's requests are
  // the entries it added, however late an async handler records the effort.
  const sent: Array<{ model?: string; effort?: string }> = []
  const effortsOf = (requests: typeof sent, model: string) =>
    requests.filter((request) => request.model === model).map((request) => request.effort)
  // A reset makes the relay resend the request, while the reset request's handler may still finish
  // later. Its write is held until after the explicit run, so a late write is always exercised.
  let releaseStaleWrite: () => void = () => {}
  const staleWriteReleased = new Promise<void>((resolve) => {
    releaseStaleWrite = resolve
  })
  let staleWrite: Promise<void> | undefined

  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, catalog)
      }

      const entry: { model?: string; effort?: string } = {}
      sent.push(entry)
      const body = await requestBody(req)
      const record = () => {
        entry.model = body.model
        entry.effort = body.reasoning?.effort
      }

      if (body.model === "none-and-low" && body.reasoning?.effort === "low" && !staleWrite) {
        req.socket.destroy()
        staleWrite = staleWriteReleased.then(record)
        return
      }

      record()

      if (body.model === "none-and-low" && body.reasoning?.effort === "none") {
        return respond(res, { error: { code: "invalid_request_body", message: "none is not supported" } }, 400)
      }

      respond(res, probeReply(body))
    },
    { deep: true, logLevel: "info" }
  )

  const result = await harness.run(["models", "--deep", "--details"])
  const firstRunCount = sent.length

  // An explicit none is still the user's request and is sent as asked.
  const explicit = await harness.run(["models", "--deep", "--model", "none-and-low", "--effort", "none"])
  releaseStaleWrite()
  await staleWrite

  const firstRun = sent.slice(0, firstRunCount)
  const explicitRun = sent.slice(firstRunCount)

  assert.equal(result.code, 0, result.output)
  assert.match(result.stdout, /Summary: 2 passed/)
  // The reset request and the relay's resend of it both asked for low.
  assert.deepEqual(effortsOf(firstRun, "none-and-low"), ["low", "low"])
  assert.deepEqual(effortsOf(firstRun, "none-only"), ["none"])

  assert.equal(explicit.code, 2)
  assert.deepEqual(effortsOf(explicitRun, "none-and-low"), ["none"])
  assert.deepEqual(effortsOf(explicitRun, "none-only"), [])
})

// The catalog's gpt-5.6-sol-fast is the priority service tier of gpt-5.6-sol: its /responses
// reply reports model gpt-5.6-sol with service_tier priority. Only that exact pair is
// accepted; a -fast suffix is not stripped in general.
test("deep CLI accepts gpt-5.6-sol reported for gpt-5.6-sol-fast and no other -fast pair", async (t) => {
  const catalog = {
    data: ["gpt-5.6-sol-fast", "gpt-6-sol-fast"].map((id) => ({
      id,
      supported_endpoints: ["/responses"],
      capabilities: { type: "chat", supports: { reasoning_effort: ["low"] } },
    })),
  }
  let reportedModel = ""

  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, catalog)
      }

      const body = await requestBody(req)
      respond(res, probeReply(body, { model: reportedModel, service_tier: "priority" }))
    },
    { deep: true, logLevel: "info" }
  )

  for (const [id, reported, code] of [
    ["gpt-5.6-sol-fast", "gpt-5.6-sol", 0],
    ["gpt-5.6-sol-fast", "gpt-5.6", 2],
    ["gpt-5.6-sol-fast", "gpt-5.6-sol-preview", 2],
    ["gpt-6-sol-fast", "gpt-6-sol", 2],
  ] as const) {
    reportedModel = reported
    const result = await harness.run(["models", "--deep", "--details", "--model", id])

    assert.equal(result.code, code, `${id} reported as ${reported}: ${result.output}`)
    // The relay's 1M context suffix may follow a known GPT ID; the match ignores it.
    assert.match(result.stdout, new RegExp(`reported=${reported.replaceAll(".", "\\.")}(?:\\[1m\\])? `))
  }
})

test("deep details distinguish unavailable endpoints without leaking catalog strings", async (t) => {
  const catalog = {
    data: [
      { id: "empty-routes", supported_endpoints: [] },
      // Unknown endpoint strings are untrusted; only their count may be printed.
      { id: "unknown-routes", supported_endpoints: [`https://hidden.invalid/${oldToken}`, "/internal-secret\u001b[31m"] },
      { id: "claude-native-only", supported_endpoints: ["/v1/messages"] },
    ],
  }

  // The chat-completions policy turns the native-only Claude entry into a policy conflict.
  const harness = await fixture(t, (_req, res) => respond(res, catalog), { deep: true, logLevel: "info", claudeUpstreamApi: "chat-completions" })

  const result = await harness.run(["models", "--deep", "--details"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /No advertised route/)
  assert.match(result.stdout, /Unsupported route/)
  assert.match(result.stdout, /Protocol policy conflict/)
  assert.match(result.stdout, /advertised_endpoints=none-compatible unknown_endpoints=2/)
  assert.match(result.stdout, /advertised_endpoints=\/v1\/messages unknown_endpoints=0/)
  assert.doesNotMatch(result.output + result.logs, /hidden.invalid|internal-secret/)
  assert.equal(harness.requests.filter((request) => request.method === "POST").length, 0)
})

test("quiet deep setup still presents device login instructions once", async (t) => {
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, deepCatalog)
      }

      respond(res, probeReply(await requestBody(req)))
    },
    { deep: true, deviceAuth: true }
  )

  const result = await harness.run(["models", "--deep"])

  assert.equal(result.code, 0)
  assert.equal(result.output.split("FIXTURE-CODE").length - 1, 1)
  assert.match(result.output, /Sign in: open https:\/\/github.com\/login\/device/)
  assert.doesNotMatch(result.output, /DEVICE_PRIVATE|Using cached|token synced|Next Copilot token refresh/)
})

const quickEditTipLine = "Tip: a click in this window pauses output; press Esc or Enter to resume."

// The lines of one stream that hold the tip or the device code, in the order they were written.
const signInOrder = (stream: string): Array<string> => stream.split("\n").flatMap((line) => {
  if (line.includes(quickEditTipLine)) {
    return ["tip"]
  }

  return line.includes("FIXTURE-CODE") ? ["code"] : []
})

const deviceCatalogHandler = async (req: IncomingMessage, res: ServerResponse) => {
  if (req.method === "GET") {
    return respond(res, deepCatalog)
  }

  respond(res, probeReply(await requestBody(req)))
}

// The QuickEdit tip goes on the stream that prints the device code, and only when that stream is a
// Windows terminal: stderr for models, where the logger is sent to stderr, and for models --deep.
for (const args of [["models"], ["models", "--deep"]]) {
  for (const terminal of [{ stdout: false, stderr: true }, { stdout: true, stderr: false }]) {
    test(`${args.join(" ")} shows the QuickEdit tip only when stderr is a Windows terminal: ${JSON.stringify(terminal)}`, async (t) => {
      const harness = await fixture(t, deviceCatalogHandler, { deep: args.includes("--deep"), deviceAuth: true, windowsTerminal: terminal })

      const result = await harness.run(args)

      assert.equal(result.code, 0, result.output)
      assert.deepEqual(signInOrder(result.stdout), [], "nothing about sign-in on stdout")
      assert.deepEqual(signInOrder(result.stderr), terminal.stderr ? ["tip", "code"] : ["code"])
    })
  }
}

// auth prints the code with the logger on stdout, so stdout decides the tip; it always reports
// the sign-in's outcome, naming the user when the lookup works.
for (const terminal of [{ stdout: true, stderr: false }, { stdout: false, stderr: true }]) {
  for (const githubUserFails of [false, true]) {
    test(`auth prints the tip on a stdout terminal and reports its outcome: ${JSON.stringify(terminal)} user lookup ${githubUserFails ? "fails" : "works"}`, async (t) => {
      const harness = await fixture(t, deviceCatalogHandler, { deviceAuth: true, windowsTerminal: terminal, githubUserFails })

      const result = await harness.run(["auth"])

      assert.equal(result.code, 0, result.output)
      assert.deepEqual(signInOrder(result.stdout), terminal.stdout ? ["tip", "code"] : ["code"])
      assert.deepEqual(signInOrder(result.stderr), [])
      assert.match(result.stdout, githubUserFails ? /Logged in; GitHub user unavailable/ : /Logged in as test/)
    })
  }
}

for (const [logLevel, captureFailures] of [["info", undefined], ["info", false], ["debug", false]] as const) {
  test(`deep details report safe refusal evidence with capture ${logLevel}/${captureFailures}`, async (t) => {
    const harness = await fixture(
      t,
      async (req, res) => {
        if (req.method === "GET") {
          return respond(res, deepCatalog)
        }

        const body = await requestBody(req)
        res.setHeader("x-github-request-id", "provider-fixture-123")
        // x-request-id carries a secret sentinel that must never reach output or logs.
        res.setHeader("x-request-id", oldToken)
        respond(res, probeReply(body, {
          id: "msg_refusal_fixture",
          choices: [{ index: 0, message: { role: "assistant", content: "PRIVATE_REFUSAL" }, finish_reason: "content_filter" }]
        }))
      },
      { deep: true, logLevel, captureFailures }
    )

    const result = await harness.run(["models", "--deep", "--model", "claude-opus-5.5", "--details"])

    assert.equal(result.code, 2)
    assert.match(result.stdout, /Refused/)
    assert.match(result.stdout, /upstream_http=200/)
    assert.match(result.stdout, /outcome=content_filter/)
    assert.match(result.stdout, /provider_request_id=provider-fixture-123/)
    assert.match(result.stdout, /message_id=msg_refusal_fixture/)

    const id = result.stdout.match(/request_id=([a-f0-9-]{36})/)?.[1]
    assert(id)
    assert.match(result.logs, new RegExp(`request_id=${id} model_probe`))
    assert.doesNotMatch(result.output + result.logs, /PRIVATE_REFUSAL|old-private-token-sentinel/)

    if (logLevel === "debug" || captureFailures !== false) {
      // The details wait at most 1 s for the capture to settle, so on slow storage they print
      // capture=pending. The command still exits only after the capture is written, so
      // the capture replays once the command returns, whichever state the details showed.
      const capture = result.stdout.match(/capture=([a-z]+)/)?.[1]
      assert.ok(capture === "complete" || capture === "pending", `unexpected capture=${capture}`)

      if (capture === "complete") {
        assert.match(result.stdout, new RegExp(`Offline replay: copilot-relay replay ${id}`))
      } else {
        assert.match(result.stdout, /Replay unavailable: capture is not complete\./)
        assert.doesNotMatch(result.stdout, /Offline replay:/)
      }

      const replayed = await harness.run(["replay", id])

      assert.equal(replayed.code, 0, replayed.output)
      assert.match(replayed.stdout, /^ {2}(?:✓|ok) MATCH +the relay reproduces the recording$/m)
    } else {
      assert.match(result.stdout, /capture=off/)
      assert.doesNotMatch(result.stdout, /Offline replay:/)
      assert.match(result.stdout, /capture is off or was not retained/)
      await assert.rejects(fs.access(path.join(harness.home, ".copilot-relay", "captures")), { code: "ENOENT" })
      await assert.rejects(fs.access(path.join(harness.home, ".copilot-relay", "failures")), { code: "ENOENT" })
    }
  })
}

test("deep details retain upstream HTTP failures instead of relabeling them as local", async (t) => {
  const harness = await fixture(
    t,
    (req, res) => req.method === "GET" ? respond(res, deepCatalog) : respond(res, { error: { message: "PRIVATE_HTTP_BODY" } }, 500),
    { deep: true }
  )

  const result = await harness.run(["models", "--deep", "--model", "claude-opus-5.5", "--details"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /HTTP 500/)
  assert.match(result.stdout, /upstream_http=500/)
  assert.doesNotMatch(result.stdout, /Unknown API error|PRIVATE_HTTP_BODY/)
  assert.equal(harness.requests.filter((request) => request.method === "POST").length, 2)
})

test("a model ID matching a refreshed token is never printed", async (t) => {
  // The only model ID equals the token the CLI refreshes to after the first probe's 401.
  let attempts = 0
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, { data: [{ id: newToken }] })
      }

      const body = await requestBody(req)
      if (++attempts === 1) {
        return respond(res, {}, 401)
      }

      respond(res, probeReply(body))
    },
    { deep: true }
  )

  const result = await harness.run(["models", "--deep", "--details"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /\[unsupported ID\]/)
  assert.doesNotMatch(result.output, /new-private-token-sentinel/)
})

// Why: deep probes checked a model ID only against the Copilot token, so a catalog ID
// holding the relay's apiKey was probed, sent upstream as a model name, and printed in the model
// column and in --details.
test("models deep never probes or prints a model ID or reply model holding the relay apiKey", async (t) => {
  const relayKey = "relay-fixture-key-0001"
  const sent: string[] = []
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, { data: [
          { id: relayKey },
          { id: `prefix-${relayKey}` },
          {
            id: "echo-model",
            name: `Echo ${relayKey}`,
            supported_endpoints: ["/responses"],
            capabilities: { type: "chat", supports: { reasoning_effort: ["low"] } },
          },
        ] })
      }

      const body = await requestBody(req)
      sent.push(body.model)
      // The reply names the key as its model.
      respond(res, probeReply(body, { model: relayKey }))
    },
    { deep: true, apiKey: relayKey, selectedId: relayKey }
  )

  const result = await harness.run(["models", "--deep", "--details"])

  assert.equal(result.code, 2, result.output)
  assert.deepEqual(sent, ["echo-model"])
  assert.equal(result.stdout.match(/^ {2}\[unsupported ID\] +\S+ SKIPPED +- +Unsupported model ID \*$/gm)?.length, 2)
  assert.match(result.stdout, /^ {2}echo-model +\S+ FAIL +\S+ +Model mismatch$/m)
  assert.match(result.stdout, /reported=unreported reason=model-mismatch/)
  assert.doesNotMatch(result.output, /relay-fixture/)
})

test("deep details distinguish failed token refresh from generic internal errors", async (t) => {
  const harness = await fixture(
    t,
    (req, res) => req.method === "GET" ? respond(res, deepCatalog) : respond(res, {}, 401),
    { deep: true, failRefresh: true }
  )

  const result = await harness.run(["models", "--deep", "--model", "claude-opus-5.5", "--details"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /Token refresh failed/)
  assert.match(result.stdout, /refresh=failure/)
  assert.match(result.stdout, /upstream_http=401/)
  assert.equal(harness.requests.filter((request) => request.method === "POST").length, 1)
})

for (const [name, env, colored] of [
  ["forced", { FORCE_COLOR: "1", NO_COLOR: undefined }, true],
  ["disabled", { FORCE_COLOR: "0", NO_COLOR: undefined }, false],
  ["NO_COLOR wins", { FORCE_COLOR: "1", NO_COLOR: "1" }, false],
  ["pipe in CI", { FORCE_COLOR: undefined, NO_COLOR: undefined, CI: "true" }, false],
] as const) {
  test(`models deep color policy: ${name}`, async (t) => {
    const harness = await fixture(
      t,
      async (req, res) => {
        if (req.method === "GET") {
          return respond(res, deepCatalog)
        }

        respond(res, probeReply(await requestBody(req)))
      },
      { deep: true }
    )

    const result = await harness.run(["models", "--deep"], env)

    assert.equal(result.code, 0)
    assert.equal(/\u001b\[32m\S+ PASS\u001b\[0m/.test(result.rawStdout), colored)
    if (!colored) {
      assert.doesNotMatch(result.rawStdout, /\u001b/)
    }

    assert.match(result.stdout, /MODEL\s+STATUS\s+TIME\s+RESULT/)
    assert.equal(harness.requests.filter((request) => request.method === "POST").length, 2)
  })
}

test("models deep selection sends only the selected exact model", async (t) => {
  const sent: string[] = []
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, deepCatalog)
      }

      const body = await requestBody(req)
      sent.push(body.model)
      respond(res, probeReply(body))
    },
    { deep: true }
  )

  const result = await harness.run(["models", "--deep", "--model", "gpt-6-astra", "--effort", "max", "--max-tokens", "64", "--details"])

  assert.equal(result.code, 0)
  assert.deepEqual(sent, ["gpt-6-astra"])
  assert.match(result.stdout, /effort=max/)
  assert.match(result.stdout, /max_tokens=64/)
  assert.match(result.stdout, /route=\/responses/)
  assert.match(result.stdout, /request_id=[a-f0-9-]{36}/)
})

for (const [name, overrides, status] of [
  ["incomplete", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "INCOMPLETE"],
  ["failed", { status: "failed" }, "FAIL"],
  ["cancelled", { status: "cancelled" }, "FAIL"],
  ["filtered", { status: "incomplete", incomplete_details: { reason: "content_filter" } }, "FAIL"],
  ["empty", { output: [] }, "FAIL"],
  ["refusal", { output: [{ type: "message", content: [{ type: "output_text", text: "partial" }, { type: "refusal", refusal: "PRIVATE_REFUSAL" }] }] }, "FAIL"],
  ["wrong model", { model: "other-model" }, "FAIL"],
] as const) {
  test(`models deep never passes ${name} responses`, async (t) => {
    const harness = await fixture(
      t,
      async (req, res) => {
        if (req.method === "GET") {
          return respond(res, deepCatalog)
        }

        respond(res, probeReply(await requestBody(req), overrides))
      },
      { deep: true }
    )

    const result = await harness.run(["models", "--deep", "--model", "gpt-6-astra"])

    assert.equal(result.code, 2)
    assert.match(result.stdout, new RegExp(status))
    assert.match(result.stdout, status === "INCOMPLETE" ? /Summary: 1 incomplete/ : /Summary: 1 failed/)
    assert.doesNotMatch(result.stdout, /\bPASS\b/)
    assert.doesNotMatch(result.output, /PRIVATE_PROBE_ANSWER/)
  })
}

test("models deep skips explicit unsupported capabilities without inference", async (t) => {
  const harness = await fixture(
    t,
    (_req, res) => respond(res, { data: [
      { id: "embedding", capabilities: { type: "embeddings" } },
      { id: "native-only", supported_endpoints: ["/v1/messages"] },
      { id: "high-only", capabilities: { supports: { reasoning_effort: ["high"] } } },
    ] }),
    { deep: true }
  )

  const result = await harness.run(["models", "--deep", "--effort", "low"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /3 skipped/)
  assert.equal(harness.requests.length, 1)
})

for (const args of [
  ["--details"],
  ["--model", "gpt-6-astra"],
  ["--deep", "--timeout", "0"],
  ["--deep", "--max-tokens", "NaN"],
  ["--deep", "--effort", "invalid"],
  ["--deep", "--model", "missing"]
]) {
  test(`models rejects invalid selection/options ${args.join(" ")}`, async (t) => {
    const harness = await fixture(t, (_req, res) => respond(res, deepCatalog), { deep: true })

    const result = await harness.run(["models", ...args])

    assert.equal(result.code, 1)
    assert.equal(harness.requests.filter((request) => request.method === "POST").length, 0)
  })
}

test("models deep handles HTTP errors without leaking shared pipeline logs", async (t) => {
  const harness = await fixture(
    t,
    (req, res) => req.method === "GET"
      ? respond(res, deepCatalog)
      : respond(res, { error: { message: "payload-private-sentinel" } }, 429),
    { deep: true }
  )

  const result = await harness.run(["models", "--deep"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /Rate limited \(429\)/)
  assert.match(result.stdout, /2 failed/)
  assert.equal((result.stdout.match(/Rate limit: wait/g) ?? []).length, 1)
  assert.equal((result.stdout.match(/request_id=[a-f0-9-]{36}/g) ?? []).length, 2)
})

for (const interrupt of [false, true]) {
  test(`models deep stops remaining probes on ${interrupt ? "interruption" : "total deadline"}`, async (t) => {
    // The fake upstream never answers a probe, so only the interrupt or the total deadline ends the run.
    const harness = await fixture(
      t,
      (req, res) => {
        if (req.method === "GET") {
          respond(res, deepCatalog)
        }
      },
      { deep: true, interrupt }
    )

    const result = await harness.run(["models", "--deep", "--timeout", "5", "--total-timeout", interrupt ? "10" : "1"])

    assert.equal(result.code, interrupt ? 130 : 2)
    if (interrupt) {
      assert.match(result.stdout, /PROBE_INTERRUPT_DELIVERED/)
      assert.match(result.stdout, /Cancelled/)
      assert.doesNotMatch(result.output, /PROBE_INTERRUPT_HANDLER_NOT_READY/)
    }

    assert.match(result.stdout, /claude-opus-5\.5\s+\S+ NOT_TESTED/)
    assert.match(result.stdout, /Summary: 2 not tested/)
    assert.doesNotMatch(result.stdout, /\bFAIL\b|\bPASS\b/)
    assert.equal(harness.requests.filter((request) => request.method === "POST").length, 1)
  })
}

test("models deep continues after a per-model timeout", async (t) => {
  // Only gpt-6-astra's probe is answered; claude-opus-5.5's hangs until the controlled deadline aborts it.
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, deepCatalog)
      }

      const body = await requestBody(req)
      if (body.model === "gpt-6-astra") {
        respond(res, probeReply(body))
      }
    },
    { deep: true, timeout: 0, controlledProbeTimeout: true }
  )

  const result = await harness.run(["models", "--deep", "--timeout", "10"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /PROBE_DEADLINE_DELIVERED/)
  assert.match(result.stdout, /PROBE_DEADLINES_INDEPENDENT/)
  assert.match(result.stdout, /claude-opus-5\.5\s+\S+ FAIL[^\n]+Timed out/)
  assert.match(result.stdout, /gpt-6-astra\s+\S+ PASS[^\n]+Ready/)
  assert.match(result.stdout, /Summary: 1 passed · 1 failed/)
  assert.equal(harness.requests.filter((request) => request.method === "POST").length, 2)
})

test("models deep recovers a rejected inference token without printing response bodies", async (t) => {
  const authorizations: string[] = []
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, deepCatalog)
      }

      const body = await requestBody(req)
      authorizations.push(req.headers.authorization ?? "")
      if (authorizations.length === 1) {
        return respond(res, {}, 401)
      }

      respond(res, probeReply(body))
    },
    { deep: true }
  )

  const result = await harness.run(["models", "--deep", "--model", "gpt-6-astra"])

  assert.equal(result.code, 0)
  assert.deepEqual(authorizations, [`Bearer ${oldToken}`, `Bearer ${newToken}`])
  assert.doesNotMatch(result.output, /PRIVATE_PROBE_ANSWER/)
})

test("models deep empty catalog has no successful checks", async (t) => {
  const harness = await fixture(t, (_req, res) => respond(res, { data: [] }), { deep: true })

  const result = await harness.run(["models", "--deep"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /Summary: no models to test/)
  assert.equal(harness.requests.length, 1)
})

test("models deep rejects explicit chat refusals even alongside text", async (t) => {
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, deepCatalog)
      }

      const body = await requestBody(req)
      respond(res, probeReply(body, {
        choices: [{
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant", content: "partial", refusal: "PRIVATE_REFUSAL",
          }
        }]
      }))
    },
    { deep: true }
  )

  const result = await harness.run(["models", "--deep", "--model", "claude-opus-5.5"])

  assert.equal(result.code, 2)
  assert.match(result.stdout, /Refused/)
  assert.doesNotMatch(result.output, /PRIVATE_REFUSAL/)
})

test("models deep missing metadata is explicitly unverified", async (t) => {
  const harness = await fixture(
    t,
    async (req, res) => {
      if (req.method === "GET") {
        return respond(res, { data: [{ id: "claude-opus-5.5" }] })
      }

      const body = await requestBody(req)
      assert.equal(body.reasoning_effort, "low")
      respond(res, probeReply(body))
    },
    { deep: true }
  )

  const result = await harness.run(["models", "--deep"])

  assert.equal(result.code, 0)
  assert.match(result.stdout, /Ready \*/)
  assert.match(result.stdout, /Effort or endpoint metadata is unverified/)
})

test("models fails safely during initial authentication", async (t) => {
  const harness = await fixture(t, () => {}, { failRefresh: true, expiredToken: true })

  const result = await harness.run()

  assert.equal(result.code, 1)
  assert.match(result.output, /Could not authenticate with GitHub Copilot/)
  assert.equal(harness.requests.length, 0)
})

test("deep probes initialize configured retention before requests and preserve four-day captures", async (t) => {
  const harness = await fixture(t, async (req, res) => {
    if (req.method === "GET") {
      return respond(res, deepCatalog)
    }

    respond(res, probeReply(await requestBody(req)))
  }, { deep: true, logLevel: "info", retentionDays: 30 })
  const { formatLogDate } = await import("../../src/lib/paths")
  const old = new Date()
  old.setDate(old.getDate() - 4)
  const ancient = new Date()
  ancient.setDate(ancient.getDate() - 31)
  for (const root of ["captures", "failures"]) {
    for (const [date, id] of [[old, "50000000-0000-4000-8000-000000000001"], [ancient, "50000000-0000-4000-8000-000000000002"]] as const) {
      const directory = path.join(harness.home, ".copilot-relay", root, formatLogDate(date), id)
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, "meta.json"), JSON.stringify({ format: 2, requestId: id, handlerSettled: true, captureState: "complete" }))
    }
  }

  const result = await harness.run(["models", "--deep", "--model", "claude-opus-5.5"])
  assert.equal(result.code, 0, result.output)
  for (const root of ["captures", "failures"]) {
    assert.ok(await fs.stat(path.join(harness.home, ".copilot-relay", root, formatLogDate(old), "50000000-0000-4000-8000-000000000001", "meta.json")))
    await assert.rejects(fs.stat(path.join(harness.home, ".copilot-relay", root, formatLogDate(ancient))), { code: "ENOENT" })
  }
})

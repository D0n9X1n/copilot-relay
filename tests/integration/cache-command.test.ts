import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import type { CacheRow } from "../../src/lib/cache-report"
import type { RequestTrace } from "../../src/lib/request-trace"
import { readLogs } from "../fixtures/logs"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// The CLI runs in a child process against fixture logs in this temporary home. paths.ts resolves
// the home directory when it is imported, so it is redirected first. Node reads USERPROFILE on
// Windows and HOME elsewhere, so both are set.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-cache-command-"))
Object.assign(process.env, testHomeEnv(home))

const { getLogPath, paths } = await import("../../src/lib/paths")

assert.ok(paths.logsDir.startsWith(home), paths.logsDir)

const { flushCaptures } = await import("../../src/lib/request-trace")

test.after(async () => {
  await flushCaptures()
  await fs.rm(home, { recursive: true, force: true })
})

const entry = new URL("../../src/main.ts", import.meta.url)
const cwd = fileURLToPath(new URL("../../", import.meta.url))

// One call on each route an hour or two ago, inside the default 24-hour window, each written to the
// file for its local date in the form the relay writes it.
const calls: Array<[number, string]> = [
  [120, "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 finish_reason=tool_calls stop_reason=unknown terminal=true input_tokens=31431 output_tokens=55 cache_read_input_tokens=30924"],
  [90, "path=/v1/messages http_status=200 body=complete model=claude-opus-5-5 finish_reason=unknown stop_reason=tool_use terminal=true input_tokens=2 output_tokens=55 cache_read_input_tokens=31136 cache_creation_input_tokens=516"],
  [60, "path=/responses http_status=200 body=complete model=gpt-5.5-2026-04-23 finish_reason=unknown stop_reason=unknown response_status=completed terminal=true input_tokens=19297 output_tokens=22 cache_read_input_tokens=17920"],
]

await fs.mkdir(paths.logsDir, { recursive: true })

for (const [minutesAgo, fields] of calls) {
  const time = new Date(Date.now() - minutesAgo * 60_000)
  await fs.appendFile(getLogPath(time), `${time.toISOString()} info request_id=req upstream_request_id=up completion ${fields}\n`)
}

// Every directory and file under a directory, with each file's content.
const snapshot = async (directory: string): Promise<Array<string>> => {
  const listed: Array<string> = []

  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const itemPath = path.join(directory, item.name)

    if (item.isDirectory()) {
      listed.push(`${itemPath}${path.sep}`, ...(await snapshot(itemPath)))
    } else {
      listed.push(`${itemPath}: ${await fs.readFile(itemPath, "utf8")}`)
    }
  }

  return listed.sort()
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

const networkFixture = new URL("../fixtures/network.ts", import.meta.url)

// Runs `copilot-relay <args>` with the temporary home. In the child, fetch throws and so does any
// socket to another host, so a network call fails the run instead of reaching out. GitHub and
// Copilot calls go through the relay's own HTTP client rather than fetch, hence the socket guard.
const run = async (args: Array<string>): Promise<CliResult> => {
  const before = await snapshot(home)
  const script = `
    const { refuseExternalConnections } = await import(${JSON.stringify(networkFixture.href)});
    refuseExternalConnections();
    globalThis.fetch = async () => {
      throw new Error("UNEXPECTED_NETWORK_ACCESS");
    };
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(entry))}, ...${JSON.stringify(args)}];
    await import(${JSON.stringify(entry.href)});
  `
  const result = await new Promise<CliResult>((resolve, reject) => {
    const child = execFile(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd,
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: "1" },
    }, (error, stdout, stderr) => {
      const code = error ? error.code : 0

      if (error?.killed || typeof code !== "number") {
        reject(error ?? new Error("Missing CLI exit code"))
        return
      }

      resolve({ code, stdout, stderr })
    })

    child.stdin?.end()
  })

  // The command only reads: nothing under the home appears, changes or goes away, config included.
  assert.deepEqual(await snapshot(home), before)
  assert.doesNotMatch(result.stdout + result.stderr, /UNEXPECTED_NETWORK_ACCESS/)

  return result
}

test("cache --json uses the ordered factory selection without creating a config", async () => {
  const result = await run(["cache", "--json"])

  assert.equal(result.code, 0, result.stderr)

  const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>
  assert.deepEqual(
    rows.map((row) => [row.model, row.route, row.requests, row.totalInputTokens, row.cacheReadTokens, row.belowGoal]),
    [
      ["gpt-6.2-astra", null, 0, 0, 0, false],
      ["claude-opus-5.5", "/chat/completions", 1, 31431, 30924, false],
      ["claude-opus-5-5", "/v1/messages", 1, 31654, 31136, false],
      ["gpt-5.5-2026-04-23", "/responses", 1, 19297, 17920, true],
    ],
  )
})

test("cache --json reads a custom selection and filters selected and historical IDs alike", async () => {
  await fs.writeFile(paths.configPath, "models:\n  - custom-gpt\n  - claude-idle\n  - claude-opus-5.5\n")
  try {
    const result = await run(["cache", "--model", "CLAUDE", "--json"])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stderr, "")
    const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>
    assert.deepEqual(rows.map((row) => [row.model, row.route, row.requests]), [
      ["claude-idle", null, 0],
      ["claude-opus-5.5", "/chat/completions", 1],
      ["claude-opus-5-5", "/v1/messages", 1],
    ])
  } finally {
    await fs.unlink(paths.configPath)
  }
})

test("cache --json groups selected catalog casing and window suffixes before counting each route", async (t) => {
  const time = new Date(2026, 9, 3, 12)
  const records = [
    "path=/responses http_status=200 model=BENCH-HOT input_tokens=8 cache_read_input_tokens=6",
    "path=/responses http_status=200 model=other wire_model=Bench-Hot[1M][1m] input_tokens=12 cache_read_input_tokens=4",
    "path=/v1/messages http_status=200 model=bench-hot input_tokens=2 cache_read_input_tokens=3",
    "path=/responses http_status=200 model=bench-hot wire_model=Bench.Hot input_tokens=9 cache_read_input_tokens=1",
  ]
  const lines = records.map((fields) => `${time.toISOString()} info completion ${fields}\n`)
  await fs.appendFile(getLogPath(time), lines.join(""))
  await fs.writeFile(paths.configPath, "models:\n  - bench-hot\n", { flag: "wx" })
  t.after(() => fs.unlink(paths.configPath))

  const report = async (extra: string[]) => {
    const result = await run(["cache", "--since", time.toISOString(), "--model", "BENCH", "--json", ...extra])
    assert.equal(result.code, 0, result.stderr)
    return JSON.parse(result.stdout) as CacheRow[]
  }

  const rows = await report([])
  assert.deepEqual(rows.map((row) => [row.model, row.route, row.requests, row.totalInputTokens, row.cacheReadTokens, row.hitRate]), [
    ["bench-hot", "/responses", 2, 20, 10, 0.5],
    ["bench-hot", "/v1/messages", 1, 5, 3, 0.6],
    ["Bench.Hot", "/responses", 1, 9, 1, 1 / 9],
  ])
  const trend = await report(["--daily"])
  assert.deepEqual(trend.map((row) => row.model), ["BENCH-HOT", "Bench-Hot[1M][1m]", "Bench.Hot", "bench-hot"])
})

test("a valid two-slot config contributes selected models without writing an upgrade", async (t) => {
  await fs.writeFile(paths.configPath, "gpt_model: old-gpt\nopusModel: claude-opus-5.5\n")
  t.after(() => fs.unlink(paths.configPath))
  const result = await run(["cache", "--json"])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, "")
  const rows = JSON.parse(result.stdout) as CacheRow[]
  assert.deepEqual(rows.slice(0, 2).map((row) => [row.model, row.requests]), [["old-gpt", 0], ["claude-opus-5.5", 1]])
})

test("an invalid config warns without echoing its contents or claiming any selection", async () => {
  try {
    for (const invalid of ["gptModel: private-value\nclaude_setup: not-a-boolean", "models: private-value"]) {
      await fs.writeFile(paths.configPath, invalid)
      const result = await run(["cache", "--json"])
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stderr, /selected models.*unavailable/i)
      assert.doesNotMatch(result.stderr + result.stdout, /private-value/)
      const rows = JSON.parse(result.stdout) as Array<Record<string, unknown>>
      assert.deepEqual(rows.map((row) => row.model), ["claude-opus-5-5", "claude-opus-5.5", "gpt-5.5-2026-04-23"])
    }
  } finally {
    await fs.unlink(paths.configPath)
  }
})

test("cache --hourly prints one row per hour, model and route, with its hit rate and warm rate", async () => {
  const result = await run(["cache", "--hourly", "--goal", "98.37"])

  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^Prompt-cache hit rate by hour ([·-]) last 24 h \1 goal 98\.37%$/m)
  assert.match(result.stdout, /^ {2}HOUR +MODEL +KNOWN\/ALL +TOKENS +HIT RATE +WARM$/m)

  // 98.36% is just under the goal and 98.38% just over it. NO_COLOR is set, so no rate is colored:
  // the mark alone says which side of the goal a row is on.
  // Each call is the only one on its model and route, so none is warm.
  assert.match(result.stdout, /claude-opus-5-5 .* (✗|x) 98\.36% +(–|-)$/m)
  assert.match(result.stdout, /claude-opus-5\.5 .* (✓|ok) 98\.38% +(–|-)$/m)
  assert.match(result.stdout, /gpt-5\.5-2026-04-23 .* (✗|x) 92\.86% +(–|-)$/m)
  assert.doesNotMatch(result.stdout, /\u001b\[/)
})

test("cache explains an unusable flag and exits 1", async () => {
  const result = await run(["cache", "--since", "yesterday"])

  assert.equal(result.code, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /--since needs a duration such as 30m, 6h or 2d/)
})

test("cache says plainly when nothing matches", async () => {
  const result = await run(["cache", "--model", "no-such-model"])

  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^No prompt-cache data in the last 24 h, models matching "no-such-model"\.$/m)
  assert.match(result.stdout, /written at logLevel info or debug and kept for logRetentionDays\.$/m)
})

test("cache --json attributes each mock upstream hop once across both client APIs", async (t) => {
  const { createServer } = await import("../../src/server")
  const { runtimeState } = await import("../../src/lib/state")
  const { withTraceObserver, withRecordedTransport } = await import("../../src/lib/request-trace")
  const { flushLogs } = await import("../../src/lib/log")
  const baseUrl = "https://cache-fixture.invalid"
  const routes = new Map([
    ["fixture-chat", "/chat/completions"],
    ["claude-opus-fixture", "/v1/messages"],
    ["fixture-responses", "/responses"],
  ])
  const models = [...routes.keys(), "fixture-unused"]
  await fs.writeFile(paths.configPath, `models:\n${models.map((id) => `  - ${id}`).join("\n")}\n`)
  runtimeState.modelRouting = { models }
  t.after(async () => {
    delete runtimeState.modelRouting
    await fs.unlink(paths.configPath)
  })
  const app = createServer({
    host: "localhost", port: 0, copilotToken: "fixture-token", vsCodeVersion: "test", copilotBaseUrl: baseUrl,
    claudeUpstreamApi: "auto", upstreamTimeoutMs: 2000,
    modelCatalog: { baseUrl, fetchedAt: Date.now(), models: new Map([...routes].map(([id, endpoint]) => [id, { supportedEndpoints: [endpoint] }])) },
  })
  // The translated response returns a different model; the raw SSE omits it entirely.
  const responseBody = {
    id: "resp_fixture", status: "completed", created_at: 1,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
    usage: { input_tokens: 8, output_tokens: 1, input_tokens_details: { cached_tokens: 2 } },
  }
  const rawSse = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: responseBody })}\n\n`
  const traces: RequestTrace[] = []
  let chatAttempts = 0
  await withTraceObserver((trace) => traces.push(trace), () => withRecordedTransport({
    fetch: async (request) => {
      const body = JSON.parse(request.body!)
      assert.equal(request.path, routes.get(body.model))
      assert.doesNotMatch(request.body! + JSON.stringify([...new Headers(request.headers)]), /wire_model|outboundModel/i)
      if (request.path === "/v1/messages") {
        return Response.json({
          type: "message", id: "msg_fixture", role: "assistant", model: "provider-echo", stop_reason: "end_turn",
          content: [{ type: "text", text: "OK" }], usage: { input_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 1 },
        })
      }

      if (request.path === "/chat/completions") {
        chatAttempts++
        if (chatAttempts === 1) {
          return Response.json({ usage: { prompt_tokens: 1000 } }, { status: 503 })
        }

        return Response.json({
          id: "chat_fixture", model: "provider-echo", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 6, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } },
        })
      }

      return body.stream ? new Response(rawSse, { headers: { "content-type": "text/event-stream" } }) : Response.json({ ...responseBody, model: "provider-echo" })
    },
    refresh: async () => assert.fail("Unexpected token refresh"),
  }, async () => {
    for (const model of routes.keys()) {
      const response = await app.request("/v1/messages", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `${model}[1m]`, max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
      })
      const text = await response.text()
      assert.equal(response.status, 200, text)
      assert.match(text, /OK/)
    }

    const raw = await app.request("/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture-responses", input: "Hi", stream: true }),
    })
    assert.equal(raw.status, 200)
    assert.equal(await raw.text(), rawSse)
  }))
  await Promise.all(traces.map((trace) => trace.finished))
  await flushLogs()
  assert.equal(chatAttempts, 2)

  const result = await run(["cache", "--model", "fixture", "--json"])
  assert.equal(result.code, 0, result.stderr)
  const rows = JSON.parse(result.stdout) as CacheRow[]
  assert.deepEqual(rows.map((row) => [row.model, row.route, row.requests, row.cacheReadTokens, row.totalInputTokens, row.hitRate]), [
    ["fixture-chat", "/chat/completions", 1, 0, 6, 0],
    ["claude-opus-fixture", "/v1/messages", 1, 4, 8, 0.5],
    ["fixture-responses", "/responses", 2, 4, 16, 0.25],
    ["fixture-unused", null, 0, 0, 0, null],
  ])
  const lines = (await readLogs()).split("\n").filter((line) =>
    line.includes(" completion path=") && traces.some((trace) => line.includes(`request_id=${trace.requestId} `)))
  assert.equal(lines.length, 5)
  assert.equal(lines.filter((line) => line.includes(" model=provider-echo ") && line.includes(" wire_model=")).length, 3)
})

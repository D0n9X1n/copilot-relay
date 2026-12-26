import assert from "node:assert/strict"
import type { PathLike } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { testHomeEnv } from "../fixtures/test-home.mjs"

import { readLogs } from "../fixtures/logs"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-capture-"))
Object.assign(process.env, testHomeEnv(home))
process.env.CONSOLA_LEVEL = "0"

const { RequestTrace, withRequestTrace, withTraceObserver, recordedFetch, recordedRefresh, cleanupCaptures, flushCaptures, markDiscardedResponse } = await import("../../src/lib/request-trace")
const { flushLogs, log, setLogLevel } = await import("../../src/lib/log")
const { paths, formatLogDate } = await import("../../src/lib/paths")

const config = { host: "127.0.0.1", port: 0, copilotBaseUrl: "https://fixture.invalid", copilotToken: "PRIVATE_CREDENTIAL", upstreamTimeoutMs: 1000, vsCodeVersion: "test" }

test.after(async () => {
  await flushCaptures()
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

test("full captures preserve large bodies but exclude credential headers", async () => {
  const request = new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { authorization: "Bearer CLIENT_SECRET", "content-type": "application/json" },
    body: JSON.stringify({ content: "x".repeat(12000) }),
  })
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000001", request, config, {}, true)
  const wrapped = trace.captureRequest(request)
  const requestBody = await wrapped.text()
  assert.equal(JSON.parse(requestBody).content.length, 12000)

  await withRequestTrace(trace, async () => {
    const response = await recordedFetch({
      path: "/chat/completions",
      method: "POST",
      body: requestBody,
      headers: { authorization: "Bearer UPSTREAM_SECRET", "content-type": "application/json" },
      upstreamRequestId: "fixture-id",
    }, async () => new Response(
      JSON.stringify({ id: "chat_fixture", choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 2 } }),
      { headers: { "content-type": "application/json" } },
    ))
    await response.text()
  })
  trace.handlerSettled()
  await trace.captureResponse(new Response('{"stop_reason":"end_turn"}', { headers: { "content-type": "application/json" } })).text()
  await trace.finished

  const dir = trace.captureDirectory!
  const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"))
  assert.equal(meta.captureState, "complete")
  assert.equal((await fs.readFile(path.join(dir, "client-request.bin"), "utf8")), requestBody)
  assert.equal((await fs.readFile(path.join(dir, "upstream-1-request.bin"), "utf8")), requestBody)
  assert.doesNotMatch(JSON.stringify(meta), /CLIENT_SECRET|UPSTREAM_SECRET|PRIVATE_CREDENTIAL|authorization/i)
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(path.join(dir, "meta.json"))).mode & 0o777, 0o600)
  }
})

test("diagnostic snapshots expose safe settled outcomes without bodies or capture files", async () => {
  const observed: Array<Awaited<ReturnType<typeof RequestTrace.create>>> = []
  const trace = await withTraceObserver(
    (value) => {
      observed.push(value)
    },
    () => RequestTrace.create(
      "10000000-0000-4000-8000-000000000017", new Request("http://localhost/v1/messages"), config, {}, false,
    ),
  )
  trace.protectCredential("ROTATED_PRIVATE_CREDENTIAL")

  // The upstream echoes the rotated credential in a response header; the
  // snapshot must not repeat it.
  await withRequestTrace(trace, async () => {
    const response = await recordedFetch({
      method: "POST",
      path: "/chat/completions",
      body: "PRIVATE_PROMPT",
      headers: {},
      upstreamRequestId: "10000000-0000-4000-8000-000000000018",
    }, async () => Response.json({
      id: "msg_safe", model: "claude-opus-5.5", choices: [{ finish_reason: "content_filter" }],
      error: { code: "PRIVATE_ERROR", message: "PRIVATE_BODY" },
    }, { headers: { "x-request-id": "ROTATED_PRIVATE_CREDENTIAL", "x-github-request-id": "provider-safe-42" } }))
    await response.text()
  })
  trace.handlerSettled()
  await trace.captureResponse(Response.json({ stop_reason: "refusal" })).text()
  await trace.finished

  assert.deepEqual(observed, [trace])
  const snapshot = trace.diagnosticSnapshot()
  assert.equal(snapshot.requestId, trace.requestId)
  assert.equal(snapshot.capture.state, "off")
  assert.equal(snapshot.exchanges[0].path, "/chat/completions")
  assert.equal(snapshot.exchanges[0].status, 200)
  assert.equal(snapshot.exchanges[0].finishReason, "content_filter")
  assert.equal(snapshot.exchanges[0].providerRequestId, "provider-safe-42")
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|ROTATED_|requestHeaders|responseHeaders|authorization/)
  assert.equal(trace.captureDirectory, undefined)
})

test("upstream completions append only a distinct, safe outbound model on the existing line", async () => {
  const { setLogLevel } = await import("../../src/lib/log")
  setLogLevel("info")
  log.level = -999
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000141", new Request("http://localhost/v1/messages"), config, {}, false)
  const cases = [
    ["wire-a", "reported", " model=reported", " wire_model=wire-a"],
    ["wire-b", undefined, "", " wire_model=wire-b"],
    ["reported", "reported", " model=reported", ""],
    [undefined, "reported", " model=reported", ""],
    ["prefix-PRIVATE_CREDENTIAL", "reported", " model=reported", ""],
    ["bad id", "reported", " model=reported", ""],
  ] as const
  for (const [index, [outboundModel, model]] of cases.entries()) {
    const response = await trace.fetch({
      path: "/responses", method: "POST", headers: {}, outboundModel, upstreamRequestId: `wire-test-${index}`,
    }, async () => Response.json({ model }))
    await response.text()
  }

  trace.handlerSettled()
  await trace.captureResponse(Response.json({})).text()
  await trace.finished
  await flushLogs()

  const prefix = `request_id=${trace.requestId} upstream_request_id=`
  const completions = (await readLogs()).split("\n").filter((line) => line.includes(prefix))
  assert.deepEqual(completions.map((line) => line.slice(line.indexOf(prefix) + prefix.length)),
    cases.map(([, , reported, wire], index) => `wire-test-${index} completion path=/responses http_status=200 body=complete${reported} finish_reason=unknown stop_reason=unknown terminal=unknown${wire}`))
})

test("trace observers are request-scoped and cannot consume a response", async () => {
  const seen: string[][] = [[], []]

  // Both requests are in flight at once; each observer must see only its own trace.
  await Promise.all(seen.map((ids, index) => withTraceObserver(
    (trace) => {
      ids.push(trace.requestId)
    },
    async () => {
      await Promise.resolve()
      const trace = await RequestTrace.create(`10000000-0000-4000-8000-00000000002${index}`, new Request("http://localhost/v1/messages"), config, {}, false)
      trace.handlerSettled()
      await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
      await trace.finished
    },
  )))

  assert.deepEqual(seen, [["10000000-0000-4000-8000-000000000020"], ["10000000-0000-4000-8000-000000000021"]])
})

test("diagnostics distinguish pending, complete and incomplete private captures", async () => {
  const complete = await RequestTrace.create("10000000-0000-4000-8000-000000000022", new Request("http://localhost/v1/messages"), config, {}, true)
  assert.equal(complete.diagnosticSnapshot().capture.state, "pending")
  complete.handlerSettled()
  await complete.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
  await complete.finished
  assert.equal(complete.diagnosticSnapshot().capture.state, "complete")

  const incomplete = await RequestTrace.create("10000000-0000-4000-8000-000000000023", new Request("http://localhost/v1/messages"), config, {}, true)
  const response = incomplete.captureResponse(new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial"))
    },
  })))
  incomplete.handlerSettled()
  await response.body!.cancel()
  await incomplete.finished
  assert.equal(incomplete.diagnosticSnapshot().capture.state, "incomplete")
})

test("nondebug observations create no capture directory", async () => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000002", new Request("http://localhost/v1/messages"), config, {}, false)
  trace.handlerSettled()
  await trace.captureResponse(new Response("{}", { headers: { "content-type": "application/json" } })).text()
  await trace.finished

  assert.equal(trace.captureDirectory, undefined)
  const dates = await fs.readdir(path.join(paths.appDir, "captures")).catch(() => [])
  for (const date of dates) {
    assert(!(await fs.readdir(path.join(paths.appDir, "captures", date))).includes(trace.requestId))
  }
})

// Why: every upstream request body used to be copied into a Buffer just to count its bytes, even
// when the trace records nothing.
test("an unrecorded upstream request body is counted without being copied", async (t) => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000030", new Request("http://localhost/v1/messages"), config, {}, false)
  const body = JSON.stringify({ content: "診断".repeat(1000) })
  const from = t.mock.method(Buffer, "from")

  await withRequestTrace(trace, async () => {
    const response = await recordedFetch({
      method: "POST",
      path: "/chat/completions",
      body,
      headers: {},
      upstreamRequestId: "10000000-0000-4000-8000-000000000031",
    }, async () => Response.json({ choices: [{ finish_reason: "stop" }] }))
    await response.text()
  })
  from.mock.restore()
  trace.handlerSettled()
  await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
  await trace.finished

  assert.equal(from.mock.calls.filter((call) => call.arguments[0] === body).length, 0)
  assert.equal(trace.manifest.exchanges[0].request.bytes, Buffer.byteLength(body))
})

test("refresh failures are recorded without credentials or a fabricated retry", async () => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000003", new Request("http://localhost/v1/messages"), config, {}, true)

  await withRequestTrace(trace, async () => {
    await assert.rejects(recordedRefresh(async () => {
      throw new Error("PRIVATE_REFRESH_DETAIL")
    }))
  })
  trace.handlerSettled()
  await trace.captureResponse(new Response("{}", { headers: { "content-type": "application/json" } })).text()
  await trace.finished

  const meta = JSON.parse(await fs.readFile(path.join(trace.captureDirectory!, "meta.json"), "utf8"))
  assert.deepEqual(meta.refreshes.map((r: { outcome: string }) => r.outcome), ["failure"])
  assert.doesNotMatch(JSON.stringify(meta), /PRIVATE_REFRESH_DETAIL|PRIVATE_CREDENTIAL/)
})

// Settles a full-capture trace and returns its parsed meta.json.
const finishTrace = async (trace: Awaited<ReturnType<typeof RequestTrace.create>>, response = Response.json({ stop_reason: "end_turn" })) => {
  trace.handlerSettled()
  await trace.captureResponse(response).text()
  await trace.finished
  return JSON.parse(await fs.readFile(path.join(trace.captureDirectory!, "meta.json"), "utf8"))
}

test("metadata and completion logs omit query strings and echoed current or refreshed credentials", async (t) => {
  const lines: string[] = []
  t.mock.method(log, "info", (...values: unknown[]) => {
    lines.push(values.join(" "))
  })
  const request = new Request("http://localhost/v1/messages?secret=PRIVATE_QUERY", {
    headers: { authorization: "Bearer CLIENT_SECRET", "x-request-id": "CLIENT_SECRET" },
  })
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000004", request, config, {}, true)
  trace.protectCredential("REFRESHED_CREDENTIAL")
  const body = JSON.stringify({ id: "REFRESHED_CREDENTIAL", model: "PRIVATE_CREDENTIAL", stop_reason: "refusal", stop_details: { category: "PRIVATE_CREDENTIAL" } })

  await withRequestTrace(trace, async () => {
    const response = await recordedFetch({
      path: "/v1/messages",
      method: "POST",
      headers: { "x-request-id": "REFRESHED_CREDENTIAL" },
      upstreamRequestId: "fixture-id",
    }, async () => new Response(body, {
      headers: { "content-type": "application/json", "x-copilot-service-request-id": "PRIVATE_CREDENTIAL" },
    }))
    await response.text()
  })
  const meta = await finishTrace(trace, new Response(body, { headers: { "content-type": "application/json" } }))

  assert.equal(meta.path, "/v1/messages")
  assert.doesNotMatch(JSON.stringify(meta) + lines.join("\n"), /PRIVATE_QUERY|CLIENT_SECRET|PRIVATE_CREDENTIAL|REFRESHED_CREDENTIAL/)
  // Metadata and logs are scrubbed; the private body capture keeps the exact bytes.
  assert.equal(await fs.readFile(path.join(trace.captureDirectory!, "upstream-1-response.bin"), "utf8"), body)
})

test("capture queue overflow is explicit without truncating the delivered request", async () => {
  // One byte past the 8 MiB capture queue limit.
  const body = "x".repeat(8 * 1024 * 1024 + 1)
  const request = new Request("http://localhost/v1/messages", { method: "POST", body })
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000005", request, config, {}, true)

  assert.equal(await trace.captureRequest(request).text(), body)

  const meta = await finishTrace(trace)
  assert.equal(meta.captureState, "incomplete")
  assert.equal(meta.captureError, "capture_queue_limit")
  assert.equal(meta.request.bytes, body.length)
})

test("capture appends refuse a replaced body file without touching its symlink target", { skip: process.platform === "win32" }, async (t) => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000006", new Request("http://localhost/v1/messages"), config, {}, true)
  const outside = path.join(home, "private-target")
  await fs.writeFile(outside, "untouched", { mode: 0o644 })
  const bodyFile = path.join(trace.captureDirectory!, "client-response.bin")
  const reader = trace.captureResponse(new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("first"))
      controller.enqueue(Buffer.from("second"))
      controller.close()
    },
  }))).body!.getReader()

  // Let the first chunk reach the body file, then swap that file for a symlink
  // before the second chunk is appended.
  await reader.read()
  await (trace as unknown as { queue: Promise<void> }).queue
  await fs.unlink(bodyFile)
  await fs.symlink(outside, bodyFile)
  t.after(async () => {
    await fs.unlink(bodyFile).catch(() => {})
    await fs.unlink(outside)
  })

  // The client still receives every chunk; only the capture stops.
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "second")
  await reader.read()
  trace.handlerSettled()
  await trace.finished

  assert.equal(await fs.readFile(outside, "utf8"), "untouched")
  assert.equal((await fs.stat(outside)).mode & 0o777, 0o644)
  assert.equal(trace.manifest.captureState, "incomplete")
})

test("client cancellation settles capture and prevents subsequent upstream work", async () => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000007", new Request("http://localhost/v1/messages"), config, {}, true)
  let upstreamCancelled = false
  await withRequestTrace(trace, () => recordedFetch(
    { path: "/v1/messages", method: "POST", headers: {}, upstreamRequestId: "fixture-id" },
    async () => new Response(new ReadableStream({
      cancel() {
        upstreamCancelled = true
      },
    })),
  ))

  const response = trace.captureResponse(new Response(new ReadableStream()))
  await response.body!.cancel()
  trace.handlerSettled()
  await trace.finished

  assert.equal(trace.signal.aborted, true)
  assert.equal(upstreamCancelled, true)
  assert.equal(trace.manifest.exchanges[0].response?.state, "cancelled")
  assert.equal(trace.manifest.captureState, "incomplete")

  let calls = 0
  await assert.rejects(withRequestTrace(trace, () => recordedFetch(
    { path: "/responses", method: "POST", headers: {}, upstreamRequestId: "late-id" },
    async () => {
      calls++
      return Response.json({})
    },
  )))
  assert.equal(calls, 0)
})

const seedCapture = async (date: string, suffix: string, state: "pending" | "complete", extra: Record<string, unknown> = {}) => {
  const id = `20000000-0000-4000-8000-${suffix.padStart(12, "0")}`
  const directory = path.join(paths.appDir, "captures", date, id)
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, "meta.json"), JSON.stringify({
    format: 1,
    requestId: id,
    captureState: state,
    handlerSettled: state === "complete",
    ...extra,
  }))
  await fs.writeFile(path.join(directory, "client-request.bin"), "fixture")
  return directory
}

test("capture retention preserves another process's pending capture and unrelated files", async () => {
  const old = "2001-01-01"
  const complete = await seedCapture(old, "1", "complete")
  const active = await seedCapture(old, "2", "pending", { ownerPid: process.pid })
  const unknown = await seedCapture(old, "3", "pending")
  const foreign = await seedCapture(old, "4", "complete")
  await fs.writeFile(path.join(foreign, "notes.txt"), "not relay data")

  await cleanupCaptures(3)

  assert.equal(await fs.stat(complete).then(() => true, () => false), false)
  for (const directory of [active, unknown, foreign]) {
    assert.equal((await fs.stat(directory)).isDirectory(), true)
  }
})

test("capture retention rejects a symlinked root without removing target records", { skip: process.platform === "win32" }, async () => {
  const root = path.join(paths.appDir, "captures")
  const saved = path.join(paths.appDir, "captures-saved")
  const outside = path.join(home, "outside-captures")
  const directory = path.join(outside, "2001-01-01", "20000000-0000-4000-8000-000000000005")
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, "meta.json"), JSON.stringify({ format: 1, requestId: path.basename(directory), captureState: "complete", handlerSettled: true }))
  await fs.rename(root, saved)
  await fs.symlink(outside, root, "dir")

  try {
    await cleanupCaptures(3).catch(() => {})
    assert.equal((await fs.stat(path.join(directory, "meta.json"))).isFile(), true)
  } finally {
    await fs.unlink(root)
    await fs.rename(saved, root)
  }
})

test("handler completion cancels an unconsumed upstream body before final capture flush", async () => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000008", new Request("http://localhost/v1/messages"), config, {}, true)
  let cancelled = false
  await withRequestTrace(trace, () => recordedFetch(
    { path: "/responses", method: "POST", headers: {}, upstreamRequestId: "unused" },
    async () => new Response(new ReadableStream({
      cancel() {
        cancelled = true
      },
    })),
  ))

  const meta = await finishTrace(trace)

  assert.equal(cancelled, true)
  assert.equal(meta.exchanges[0].response.state, "cancelled")
  assert.equal(meta.captureState, "incomplete")
})

test("finalization preserves a replacement regular metadata file", async () => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000009", new Request("http://localhost/v1/messages"), config, {}, true)
  const metaFile = path.join(trace.captureDirectory!, "meta.json")
  await fs.rename(metaFile, path.join(trace.captureDirectory!, "meta.original.json"))
  await fs.writeFile(metaFile, "replacement metadata")

  trace.handlerSettled()
  await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
  await trace.finished

  assert.equal(await fs.readFile(metaFile, "utf8"), "replacement metadata")
  assert.equal(trace.manifest.captureState, "incomplete")
})

for (const native of [false, true]) {
  test(`upstream echoed bearer is excluded from ordinary ${native ? "native" : "chat"} error logs`, async () => {
    const { createServer } = await import("../../src/server")
    const { withRecordedTransport } = await import("../../src/lib/request-trace")
    const { setLogLevel } = await import("../../src/lib/log")
    const token = `ECHOED_PRIVATE_BEARER_${native ? "native" : "chat"}`

    // Write the log file at info level while keeping the console silent.
    setLogLevel("info")
    log.level = -999

    const response = await withRecordedTransport({
      fetch: async () => Response.json({ error: { message: `Bearer ${token}` } }, { status: 400, headers: { "x-error-token": token } }),
      refresh: async () => {},
    }, () => createServer({
      ...config,
      copilotToken: token,
      claudeUpstreamApi: native ? "messages" : "chat-completions",
    }).fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5.5", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
    })))
    assert.equal(response.status, 400)
    await response.text()
    await flushLogs()

    const logs = await readLogs()
    assert.equal(logs.includes(token), false, "An upstream echo disclosed the configured bearer in ordinary logs")
    assert.match(logs, /redacted/)
  })
}

test("capture retention keeps the cutoff local calendar day", async () => {
  // Three days of retention keep today and the two days before it.
  const now = new Date(2026, 10, 2, 12)
  const cutoffDay = new Date(now)
  cutoffDay.setDate(cutoffDay.getDate() - 2)
  const expiredDay = new Date(cutoffDay)
  expiredDay.setDate(expiredDay.getDate() - 1)
  const keep = await seedCapture(formatLogDate(cutoffDay), "6", "complete")
  const remove = await seedCapture(formatLogDate(expiredDay), "7", "complete", { format: 2 })

  await cleanupCaptures(3, now)

  assert.equal((await fs.stat(keep)).isDirectory(), true)
  assert.equal(await fs.stat(remove).then(() => true, () => false), false)
})

// On Windows, Node 22.13.1 reports dev 0 for a path stat and the volume serial number for a stat
// of the open handle, for the same file. Every path stat is made to look like that, whatever Node
// runs the test.
test("capture retention removes an expired capture while path stats report dev 0 on Windows", { skip: process.platform !== "win32" }, async (t) => {
  const lstat = fs.lstat
  t.mock.method(fs, "lstat", async (target: PathLike) => {
    const stat = await lstat(target)
    stat.dev = 0
    return stat
  })

  const now = new Date(2026, 10, 2, 12)
  const expiredDay = new Date(now)
  expiredDay.setDate(expiredDay.getDate() - 3)
  const remove = await seedCapture(formatLogDate(expiredDay), "48", "complete")

  await cleanupCaptures(3, now)

  assert.equal(await fs.stat(remove).then(() => true, () => false), false)
})

// Why: admission accepts the relay's apiKey in either header, and a copy
// of it in any other allowlisted header must still be withheld from metadata.
// The configured key is protected whichever header carried it.
test("capture metadata never records the relay apiKey, whichever header carried it", async () => {
  const relayKey = "RELAY_CONFIGURED_KEY_SENTINEL"
  const attempts: Array<[string, Record<string, string>]> = [
    ["10000000-0000-4000-8000-000000000101", { authorization: `Bearer ${relayKey}` }],
    ["10000000-0000-4000-8000-000000000102", { "x-api-key": relayKey }],
    ["10000000-0000-4000-8000-000000000103", { "anthropic-beta": relayKey }],
  ]

  for (const [requestId, headers] of attempts) {
    const request = new Request("http://localhost/v1/messages", { headers })
    const trace = await RequestTrace.create(requestId, request, { ...config, apiKey: relayKey }, {}, true)
    const meta = await finishTrace(trace)

    assert.ok(!JSON.stringify(meta).includes(relayKey), JSON.stringify(headers))
  }
})

const traceCatalog = {
  baseUrl: config.copilotBaseUrl,
  models: new Map([
    ["claude-test", { limits: { max_context_window_tokens: 1000, max_prompt_tokens: 900, max_output_tokens: 8 } }],
    ["gpt-test", { type: "chat", supportedEndpoints: ["/responses"] }],
  ]),
}

test("a trace that does not capture holds no copy of the model catalog", async () => {
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000111", new Request("http://localhost/v1/messages"), config, { modelCatalog: traceCatalog }, false)
  trace.handlerSettled()
  await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
  await trace.finished

  assert.equal(trace.manifest.runtime.models, undefined)
  assert.equal(trace.manifest.runtime.catalogCurrent, true)
})

test("a capturing trace writes the model catalog it started with to its metadata", async () => {
  const models = ["claude-test", "gpt-test[1m]"]
  const admitted = [...models]
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000112", new Request("http://localhost/v1/messages"), config, { modelCatalog: traceCatalog, modelRouting: { models } }, true)
  models.reverse()
  const meta = await finishTrace(trace)

  assert.equal(meta.format, 2)
  assert.deepEqual(meta.runtime.selectedModelIds, admitted)
  assert.equal(Object.hasOwn(meta.runtime, "modelRouting"), false)
  assert.deepEqual(meta.runtime.models, [...traceCatalog.models.entries()])
  assert.equal(meta.runtime.catalogCurrent, true)
})

let failureSequence = 0
const failureTrace = async (route = "/v1/messages", body: string | null = '{"prompt":"PRIVATE_BODY"}') => {
  const request = new Request(`http://localhost${route}`, {
    method: "POST",
    headers: { authorization: "Bearer PRIVATE_CLIENT", "content-type": "application/json" },
    body,
  })
  const trace = await RequestTrace.create(
    `30000000-0000-4000-8000-${String(++failureSequence).padStart(12, "0")}`,
    request, config, {}, "failures",
  )
  assert.equal(await trace.captureRequest(request).text(), body ?? "")
  return trace
}

// Where a failure capture goes when it is written.
const failureDirectory = (trace: { requestId: string }): string =>
  path.join(paths.appDir, "failures", formatLogDate(new Date()), trace.requestId)

// Makes a held capture go to disk before its request ends, as a shutdown does.
const writeEarly = async (trace: Awaited<ReturnType<typeof RequestTrace.create>>): Promise<string> => {
  void flushCaptures()
  await (trace as unknown as { queue: Promise<void> }).queue
  assert.equal(trace.captureDirectory, failureDirectory(trace))
  return trace.captureDirectory
}

// Counts the calls that create a file or directory, or open one.
const countDiskCalls = (t: TestContext): () => number => {
  const mocks = (["mkdir", "open", "lstat"] as const).map((name) => t.mock.method(fs, name))
  return () => mocks.reduce((sum, mock) => sum + mock.mock.callCount(), 0)
}

test("failure-only capture leaves the disk alone while a request runs and after it succeeds", async (t) => {
  setLogLevel("error")
  t.after(() => setLogLevel("info"))
  await flushLogs()
  const diskCalls = countDiskCalls(t)
  const copied = t.mock.method(Buffer, "from")
  const trace = await failureTrace()
  const chunk = new TextEncoder().encode('{"status":"completed"}')
  const response = await trace.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture", body: "OUTBOUND" }, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(chunk)
      controller.close()
    },
  })))
  await response.text()
  assert.equal(trace.diagnosticSnapshot().capture.state, "pending")

  trace.handlerSettled()
  await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
  await trace.finished

  assert.equal(diskCalls(), 0)
  assert.equal(copied.mock.calls.some((call) => call.arguments[0] as unknown === chunk || call.arguments[0] as unknown === "OUTBOUND"), false)
  assert.equal(trace.captureDirectory, undefined)
  assert.equal(trace.diagnosticSnapshot().capture.state, "off")
})

test("a failure capture written at the end equals one written as the request ran", async () => {
  const written: Array<{ meta: Record<string, unknown>; files: Record<string, string> }> = []
  for (const early of [true, false]) {
    const trace = await failureTrace()
    if (early) {
      await writeEarly(trace)
    }

    const response = await trace.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture", body: "OUTBOUND \u8a3a\u65ad" }, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"status":'))
        controller.enqueue(new TextEncoder().encode('"failed"}'))
        controller.close()
      },
    })))
    await response.text()
    const meta = await finishTrace(trace, Response.json({ error: "PRIVATE" }, { status: 502 }))
    const files: Record<string, string> = {}
    for (const name of (await fs.readdir(trace.captureDirectory!)).sort()) {
      const file = path.join(trace.captureDirectory!, name)
      if (process.platform !== "win32") {
        assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
      }

      files[name] = name === "meta.json" ? "" : await fs.readFile(file, "utf8")
    }

    const { requestId: _id, startedAt: _started, ...rest } = meta
    written.push({ meta: rest, files })
  }

  assert.deepEqual(written[1], written[0])
  assert.equal(written[1].meta.captureState, "complete")
  assert.deepEqual(Object.keys(written[1].files), [
    "client-request.bin", "client-response.bin", "meta.json", "upstream-1-request.bin", "upstream-1-response.bin",
  ])
  assert.equal(written[1].files["upstream-1-response.bin"], '{"status":"failed"}')
})

test("a long response moves a held capture to disk, and success still deletes it", async () => {
  const trace = await failureTrace()
  const part = "x".repeat(700 * 1024)
  const response = await trace.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture" }, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`{"status":"completed","output":"${part}`))
      controller.enqueue(new TextEncoder().encode(`${part}"}`))
      controller.close()
    },
  })))
  await response.text()
  await (trace as unknown as { queue: Promise<void> }).queue

  assert.equal(trace.captureDirectory, failureDirectory(trace))
  assert.equal(JSON.parse(await fs.readFile(path.join(trace.captureDirectory, "meta.json"), "utf8")).captureState, "pending")
  assert.equal((await fs.stat(path.join(trace.captureDirectory, "upstream-1-response.bin"))).size, trace.manifest.exchanges[0].response!.bytes)

  await settle(trace, Response.json({ stop_reason: "end_turn" }))
  await assert.rejects(fs.stat(failureDirectory(trace)), { code: "ENOENT" })
})

test("what a request held before its first write does not count as falling behind the disk", async () => {
  // Together more than the 8 MiB that may wait behind a write, each less.
  const body = "x".repeat(5 * 1024 * 1024)
  const trace = await failureTrace("/v1/messages", body)
  let part = 0
  const response = await trace.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture", body }, async () => new Response(new ReadableStream({
    pull(controller) {
      if (part++ < 40) {
        controller.enqueue(new TextEncoder().encode(`: ${"x".repeat(16 * 1024)}\n\n`))
      } else {
        controller.enqueue(new TextEncoder().encode('data: {"status":"completed"}\n\n'))
        controller.close()
      }
    },
  }), { headers: { "content-type": "text/event-stream" } }))
  await response.text()
  await settle(trace, Response.json({ stop_reason: "end_turn" }))

  assert.equal(trace.manifest.captureError, undefined)
  await assert.rejects(fs.stat(failureDirectory(trace)), { code: "ENOENT" })
})

test("a long response of small chunks reaches the disk in order, in few writes", async (t) => {
  const trace = await failureTrace()
  const lines = Array.from({ length: 6000 }, (_, index) => `data: {"type":"response.output_text.delta","delta":"${index}"}\n\n`)
  lines.push('data: {"type":"response.failed"}\n\n')
  let index = 0
  const lstat = t.mock.method(fs, "lstat")
  const meta = await finishTrace(trace, new Response(new ReadableStream({
    pull(controller) {
      const line = lines[index++]
      if (line === undefined) {
        controller.close()
      } else {
        controller.enqueue(new TextEncoder().encode(line))
      }
    },
  }), { headers: { "content-type": "text/event-stream" } }))

  assert.equal(meta.captureState, "complete")
  assert.equal(meta.response.chunks.length, lines.length)
  assert.equal(await fs.readFile(path.join(trace.captureDirectory!, "client-response.bin"), "utf8"), lines.join(""))
  assert.ok(lstat.mock.callCount() < 100, `${lstat.mock.callCount()} checks`)
})

test("held captures share one memory limit, which ended requests give back", async () => {
  // Eight requests of 4 MiB pass the shared limit when they overlap, and never when they do not.
  const body = "x".repeat(4 * 1024 * 1024)
  const succeed = (trace: Awaited<ReturnType<typeof RequestTrace.create>>) =>
    settle(trace, Response.json({ stop_reason: "end_turn" }))
  for (let request = 0; request < 8; request++) {
    const trace = await failureTrace("/v1/messages", body)
    await succeed(trace)
    assert.equal(trace.captureDirectory, undefined)
  }

  const traces: Array<Awaited<ReturnType<typeof RequestTrace.create>>> = []
  for (let request = 0; request < 8; request++) {
    traces.push(await failureTrace("/v1/messages", body))
  }

  await Promise.all(traces.map((trace) => (trace as unknown as { queue: Promise<void> }).queue))
  const onDisk = traces.map((trace) => trace.captureDirectory !== undefined)
  await Promise.all(traces.map(succeed))
  assert.equal(onDisk[0], false)
  assert.ok(onDisk.includes(true))
  for (const trace of traces) {
    await assert.rejects(fs.stat(failureDirectory(trace)), { code: "ENOENT" })
  }
})

test("a capture's pending manifest is on the disk before its first body file exists", async (t) => {
  const trace = await failureTrace()
  const directory = failureDirectory(trace)
  const steps: string[] = []
  const open = fs.open
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    const name = path.relative(directory, String(args[0]))
    if (name.endsWith(".bin")) {
      steps.push(`open ${name}`)
    } else if (name === "" || name === "meta.json") {
      const sync = handle.sync.bind(handle)
      t.mock.method(handle, "sync", async () => {
        await sync()
        steps.push(`sync ${name || "directory"}`)
      })
    }

    return handle
  })
  await writeEarly(trace)
  await settle(trace, Response.json({ stop_reason: "end_turn" }))

  // Windows cannot open a directory to sync it.
  const synced = process.platform === "win32" ? ["sync meta.json"] : ["sync meta.json", "sync directory"]
  assert.deepEqual(steps, [...synced, "open client-request.bin"])
})

test("bytes of a write that has not ended still count toward the shared limit, but not as waiting", async (t) => {
  const body = "x".repeat(6 * 1024 * 1024)
  const slow = await failureTrace("/v1/messages", body)
  const send = () => slow.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture", body }, async () => Response.json({ status: "completed" }))
  await (await send()).text()

  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const open = fs.open
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    if (String(args[0]) === path.join(failureDirectory(slow), "client-request.bin")) {
      await blocked
    }

    return open(...args)
  })
  void flushCaptures()

  // 12 MiB are in that write, so 6 MiB more pass the limit of 16 MiB.
  const other = await failureTrace("/v1/messages", body)
  const deadline = Date.now() + 2000
  while (other.captureDirectory === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  const otherOnDisk = other.captureDirectory !== undefined
  await (await send()).text()
  const slowError = slow.manifest.captureError
  release()
  await Promise.all([slow, other].map((trace) => settle(trace, Response.json({ stop_reason: "end_turn" }))))
  assert.equal(otherOnDisk, true)
  assert.equal(slowError, undefined)

  // Every byte was given back once: the next request may hold 12 MiB again, and a third 6 MiB not.
  const next = [await failureTrace("/v1/messages", body), await failureTrace("/v1/messages", body), await failureTrace("/v1/messages", body)]
  await Promise.all(next.map((trace) => (trace as unknown as { queue: Promise<void> }).queue))
  const onDisk = next.map((trace) => trace.captureDirectory !== undefined)
  await Promise.all(next.map((trace) => settle(trace, Response.json({ stop_reason: "end_turn" }))))
  assert.deepEqual(onDisk, [false, false, true])
})

test("a shutdown writes a held capture of an unfinished request as pending", async () => {
  const trace = await failureTrace()
  const directory = await writeEarly(trace)
  const meta = JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8"))
  assert.equal(meta.captureState, "pending")
  assert.equal(await fs.readFile(path.join(directory, "client-request.bin"), "utf8"), '{"prompt":"PRIVATE_BODY"}')

  trace.controller.abort()
  trace.handlerSettled()
  await flushCaptures()
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8")).captureState, "incomplete")
})

test("a held capture whose body cannot be written is not called complete", async (t) => {
  const trace = await failureTrace()
  const open = fs.open
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    if (String(args[0]).endsWith("client-request.bin")) {
      throw Object.assign(new Error("fixture full disk"), { code: "ENOSPC" })
    }

    return open(...args)
  })
  const meta = await finishTrace(trace, Response.json({}, { status: 500 }))
  assert.equal(meta.captureState, "incomplete")
  assert.equal(meta.captureError, "capture_write_failed")
})

for (const [name, payload, retained, route] of [
  ["normal stop", { stop_reason: "end_turn" }, false],
  ["token stop", { stop_reason: "max_tokens" }, false],
  ["chat token stop", { choices: [{ finish_reason: "length" }] }, false],
  ["Responses token stop", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, false, "/v1/responses"],
  ["count tokens", { input_tokens: 12 }, false, "/v1/messages/count_tokens"],
  ["refusal", { stop_reason: "refusal" }, true],
  ["content filter", { choices: [{ finish_reason: "content_filter" }] }, true],
  ["Responses refusal content", { status: "completed", output: [{ content: [{ type: "refusal", refusal: "PRIVATE_REFUSAL" }] }] }, true, "/v1/responses"],
  ["Responses failed", { status: "failed" }, true, "/v1/responses"],
  ["Responses cancelled", { status: "cancelled" }, true, "/v1/responses"],
  ["Responses unknown incomplete", { status: "incomplete" }, true, "/v1/responses"],
  ["native search unavailable", { stop_reason: "end_turn", content: [{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "unavailable" } }] }, true],
  ["missing terminal", { content: [] }, true],
  ["unknown terminal", { stop_reason: "unknown" }, true],
  ["large JSON", { stop_reason: "end_turn", content: "x".repeat(2 * 1024 * 1024) }, true],
] as const) {
  test(`failure-only capture ${retained ? "retains" : "drops"} ${name}`, async () => {
    const trace = await failureTrace(route)
    const directory = failureDirectory(trace)
    trace.handlerSettled()
    const body = JSON.stringify(payload)
    assert.equal(await trace.captureResponse(Response.json(payload)).text(), body)
    await trace.finished
    if (retained) {
      assert.equal(trace.captureDirectory, directory)
      const meta = JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8"))
      assert.equal(meta.captureState, "complete")
      assert.equal(await fs.readFile(path.join(directory, "client-response.bin"), "utf8"), body)
      assert.doesNotMatch(JSON.stringify(meta), /PRIVATE_CLIENT|PRIVATE_CREDENTIAL|authorization/)
    } else {
      await assert.rejects(fs.stat(directory), { code: "ENOENT" })
      assert.equal(trace.diagnosticSnapshot().capture.state, "off")
    }
  })
}

for (const [name, first] of [
  ["SSE error", { type: "error", error: { type: "api_error" } }],
  ["Responses refusal delta", { type: "response.refusal.delta", delta: "PRIVATE_REFUSAL" }],
  ["Responses refusal done", { type: "response.refusal.done", refusal: "PRIVATE_REFUSAL" }],
  ["Responses refusal part", { type: "response.content_part.done", part: { type: "refusal", refusal: "PRIVATE_REFUSAL" } }],
  ["SSE overflow", { type: "response.output_text.delta", delta: "x".repeat(2 * 1024 * 1024) }],
] as const) {
  test(`failure-only capture latches ${name} before a later completion`, async () => {
    const trace = await failureTrace("/v1/responses")
    const body = `data: ${JSON.stringify(first)}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n`
    await finishTrace(trace, new Response(body, { headers: { "content-type": "text/event-stream" } }))
    assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
    assert.equal(await fs.readFile(path.join(trace.captureDirectory!, "client-response.bin"), "utf8"), body)
  })
}

for (const failure of ["handler", "validation", "fetch", "upstream-status", "upstream-refusal", "discarded-retry", "refresh"] as const) {
  test(`failure-only capture keeps recovered ${failure} evidence`, async () => {
    const trace = await failureTrace()
    if (failure === "handler") {
      trace.handlerSettled(new Error("PRIVATE_HANDLER_ERROR"))
    } else if (failure === "validation") {
      trace.recordFailure("local-validation")
    } else if (failure === "refresh") {
      await assert.rejects(trace.refresh(async () => {
        throw new Error("PRIVATE_REFRESH_ERROR")
      }))
    } else {
      await withRequestTrace(trace, async () => {
        const pending = recordedFetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture" }, async () => {
          if (failure === "fetch") {
            throw new Error("PRIVATE_FETCH_ERROR")
          }

          return Response.json({ status: "completed", ...(failure === "upstream-refusal" && { output: [{ content: [{ type: "refusal" }] }] }) }, { status: failure === "upstream-status" || failure === "discarded-retry" ? 503 : 200 })
        })
        if (failure === "fetch") {
          await assert.rejects(pending)
        } else {
          const response = await pending
          if (failure === "discarded-retry") {
            const { markDiscardedResponse } = await import("../../src/lib/request-trace")
            markDiscardedResponse(response)
          }

          await response.text()
        }
      })
    }

    const meta = await finishTrace(trace)
    assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
    assert.equal(meta.captureState, "complete")
  })
}

// Each attempt is one upstream call on the given path: "fetch" fails at the transport, a number
// is the status the upstream answered.
for (const [name, attempts, retained] of [
  ["one transport failure recovered by a retry", [["/responses", "fetch"], ["/responses", 200]], false],
  ["two transport failures recovered by a retry", [["/v1/messages", "fetch"], ["/v1/messages", "fetch"], ["/v1/messages", 200]], false],
  ["a transport failure retried into an HTTP error", [["/responses", "fetch"], ["/responses", 503]], true],
  ["a transport failure followed by success on another path", [["/responses", "fetch"], ["/chat/completions", 200]], true],
  ["a transport failure with no retry", [["/responses", "fetch"]], true],
] as const) {
  test(`failure-only capture ${retained ? "keeps" : "drops"} ${name}`, async () => {
    const trace = await failureTrace()
    const directory = failureDirectory(trace)
    await withRequestTrace(trace, async () => {
      for (const [route, outcome] of attempts) {
        const pending = recordedFetch({ method: "POST", path: route, headers: {}, upstreamRequestId: "fixture" }, async () => {
          if (outcome === "fetch") {
            throw new TypeError("fetch failed")
          }

          return Response.json({ status: "completed", stop_reason: "end_turn" }, { status: outcome })
        })
        if (outcome === "fetch") {
          await assert.rejects(pending)
        } else {
          await (await pending).text()
        }
      }
    })

    trace.handlerSettled()
    await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
    await trace.finished
    if (retained) {
      assert.equal(trace.captureDirectory, directory)
      await fs.stat(path.join(directory, "meta.json"))
    } else {
      await assert.rejects(fs.stat(directory), { code: "ENOENT" })
    }
  })
}

for (const status of [400, 499, 500]) {
  test(`failure-only capture retains HTTP ${status}`, async () => {
    const trace = await failureTrace()
    const meta = await finishTrace(trace, Response.json({ error: "PRIVATE_ERROR" }, { status }))
    assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
    assert.equal(meta.captureState, "complete")
    assert.equal(meta.status, status)
  })
}

test("failure-only capture retains client cancellation as incomplete", async () => {
  const trace = await failureTrace()
  const response = trace.captureResponse(new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{"stop_reason":"end_turn"}'))
  } })))
  const reader = response.body!.getReader()
  await reader.read()
  await reader.cancel()
  trace.handlerSettled()
  await trace.finished
  assert.equal(trace.diagnosticSnapshot().capture.state, "incomplete")
  assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
  assert.ok(JSON.parse(await fs.readFile(path.join(trace.captureDirectory!, "meta.json"), "utf8")).abort)
})

for (const change of ["unexpected", "replaced", "symlink", "directory"] as const) {
  test(`failure-only success deletion preserves ${change} capture data`, { skip: change === "symlink" && process.platform === "win32" }, async (t) => {
    // Windows refuses a directory rename while it holds an open body file. A bodyless request
    // leaves only the closed metadata file, so the replacement tests the same identity guard.
    const trace = await failureTrace("/v1/messages", change === "directory" ? null : undefined)
    t.after(async () => {
      trace.handlerSettled()
      if (!trace.manifest.response) {
        await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
      }

      await trace.finished
    })
    const directory = await writeEarly(trace)
    const metaFile = path.join(directory, "meta.json")
    const saved = `${directory}-saved`
    let protectedFile = path.join(directory, "notes.txt")
    if (change === "unexpected") {
      await fs.writeFile(protectedFile, "USER_DATA")
    } else if (change === "directory") {
      await fs.rename(directory, saved)
      await fs.mkdir(directory)
      protectedFile = path.join(directory, "meta.json")
      await fs.writeFile(protectedFile, "USER_DATA")
    } else {
      const outside = path.join(home, `protected-${change}`)
      await fs.writeFile(outside, "USER_DATA")
      await fs.unlink(metaFile)
      if (change === "symlink") {
        await fs.symlink(outside, metaFile)
      } else {
        await fs.copyFile(outside, metaFile)
      }

      protectedFile = metaFile
    }

    trace.handlerSettled()
    await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
    await trace.finished
    assert.equal(path.basename(path.dirname(path.dirname(directory))), "failures")
    assert.equal(await fs.readFile(protectedFile, "utf8"), "USER_DATA")
    assert.notEqual(trace.diagnosticSnapshot().capture.state, "off")
  })
}

test("failure-only finalization stays active until safe deletion finishes", async (t) => {
  const trace = await failureTrace()
  const directory = await writeEarly(trace)
  let release!: () => void
  let entered!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const deleting = new Promise<void>((resolve) => {
    entered = resolve
  })
  const unlink = fs.unlink
  let intercepted = false
  t.mock.method(fs, "unlink", async (file: PathLike) => {
    if (String(file).startsWith(`${directory}${path.sep}`) && !intercepted) {
      intercepted = true
      entered()
      await blocked
    }

    return unlink(file)
  })
  trace.handlerSettled()
  await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
  await Promise.race([deleting, trace.finished])
  try {
    assert.equal(intercepted, true, "successful capture must enter safe deletion")
    let flushed = false
    const flushing = flushCaptures().then(() => {
      flushed = true
    })
    const future = new Date()
    future.setDate(future.getDate() + 10)
    await cleanupCaptures(3, future)
    assert.equal(flushed, false)
    assert.ok(await fs.stat(path.join(directory, "meta.json")))
    release()
    await flushing
    await assert.rejects(fs.stat(directory), { code: "ENOENT" })
  } finally {
    release()
    await trace.finished
  }
})

test("retention sweeps settled captures in both private roots", async () => {
  const debug = await seedCapture("2001-01-01", "201", "complete")
  const failure = await seedCapture("2001-01-01", "202", "complete")
  const destination = failure.replace(`${path.sep}captures${path.sep}`, `${path.sep}failures${path.sep}`)
  await fs.mkdir(path.dirname(destination), { recursive: true })
  await fs.rename(failure, destination)
  await cleanupCaptures(3)
  await assert.rejects(fs.stat(debug), { code: "ENOENT" })
  await assert.rejects(fs.stat(destination), { code: "ENOENT" })
})

test("failure-only capture retains a large upstream outcome even with a small successful client body", async () => {
  const trace = await failureTrace()
  const body = JSON.stringify({ status: "completed", output: [{ content: [{ type: "output_text", text: "x".repeat(2 * 1024 * 1024) }] }] })
  const response = await trace.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture" }, async () => new Response(body))
  assert.equal(await response.text(), body)
  const meta = await finishTrace(trace)
  assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
  assert.equal(meta.captureState, "complete")
  assert.equal(await fs.readFile(path.join(trace.captureDirectory!, "upstream-1-response.bin"), "utf8"), body)
})

test("failure-only capture keeps an oversized outbound request honestly incomplete", async () => {
  const trace = await failureTrace()
  const body = "x".repeat(8 * 1024 * 1024 + 1)
  const response = await trace.fetch({ method: "POST", path: "/v1/messages", headers: {}, upstreamRequestId: "fixture", body }, async () => Response.json({ stop_reason: "end_turn" }))
  await response.text()
  const meta = await finishTrace(trace)
  assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
  assert.equal(meta.captureState, "incomplete")
  assert.equal(meta.captureError, "capture_queue_limit")
  assert.equal(meta.exchanges[0].request.bytes, body.length)
})

for (const state of ["error", "cancelled"] as const) {
  test(`failure-only capture keeps non-discarded upstream ${state} incomplete`, async () => {
    const trace = await failureTrace()
    const response = await trace.fetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture" }, async () => new Response(new ReadableStream({
      pull(controller) {
        if (state === "error") {
          controller.error(new Error("PRIVATE_STREAM_ERROR"))
        }
      },
    })))
    if (state === "error") {
      await assert.rejects(response.text())
    }

    const meta = await finishTrace(trace)
    assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
    assert.equal(meta.captureState, "incomplete")
    assert.equal(meta.exchanges[0].response.state, state)
  })
}

for (const capture of [true, "failures"] as const) {
  test(`capture initialization does not consume the owned upstream deadline, mode=${capture}`, async (t) => {
    await flushLogs()
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const mkdir = fs.mkdir
    t.mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
      t.mock.timers.tick(2000)
      return mkdir(...args)
    })
    const trace = await RequestTrace.create(
      `50000000-0000-4000-8000-${capture === true ? "000000000001" : "000000000002"}`,
      new Request("http://localhost/v1/messages"), config, {}, capture,
    )
    try {
      assert.equal(trace.upstreamDeadline?.aborted, false)
      t.mock.timers.tick(config.upstreamTimeoutMs - 1)
      assert.equal(trace.upstreamDeadline?.aborted, false)
      t.mock.timers.tick(1)
      assert.equal(trace.upstreamDeadline?.aborted, true)
    } finally {
      trace.handlerSettled()
      await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
      await trace.finished
    }
  })
}

test("failed capture initialization leaves the owned upstream deadline available", async (t) => {
  await flushLogs()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { upstreamDeadlineCounts } = await import("../../src/lib/deadline")
  const before = upstreamDeadlineCounts()
  const mkdir = fs.mkdir
  let injected = false
  t.mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
    if (!injected) {
      injected = true
      t.mock.timers.tick(2000)
      throw Object.assign(new Error("fixture capture failure"), { code: "EACCES" })
    }

    return mkdir(...args)
  })
  const trace = await RequestTrace.create(
    "50000000-0000-4000-8000-000000000004", new Request("http://localhost/v1/messages"), config, {}, true,
  )
  try {
    assert.equal(trace.manifest.captureError, "capture_initialization_failed")
    assert.equal(trace.upstreamDeadline?.aborted, false)
    const armed = upstreamDeadlineCounts()
    assert.equal(armed.created - before.created, 1)
    assert.equal(armed.disposed - before.disposed, 0)
  } finally {
    trace.handlerSettled()
    await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
    await trace.finished
  }

  assert.equal(upstreamDeadlineCounts().disposed - before.disposed, 1)
})

test("client cancellation during capture setup disposes the owned deadline", async (t) => {
  const { upstreamDeadlineCounts } = await import("../../src/lib/deadline")
  const before = upstreamDeadlineCounts()
  const controller = new AbortController()
  const mkdir = fs.mkdir
  t.mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
    controller.abort()
    return mkdir(...args)
  })
  const trace = await RequestTrace.create(
    "50000000-0000-4000-8000-000000000005", new Request("http://localhost/v1/messages", { signal: controller.signal }), config, {}, true,
  )
  try {
    assert.equal(trace.signal.aborted, true)
    const after = upstreamDeadlineCounts()
    assert.equal(after.created - before.created, 1)
    assert.equal(after.disposed - before.disposed, 1)
  } finally {
    trace.handlerSettled()
    await trace.finished
  }
})

test("capture initialization preserves caller-owned deadline expiration", async (t) => {
  await flushLogs()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { createUpstreamDeadline } = await import("../../src/lib/deadline")
  const deadline = createUpstreamDeadline(1000)
  const mkdir = fs.mkdir
  t.mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
    t.mock.timers.tick(2000)
    return mkdir(...args)
  })
  const trace = await RequestTrace.create(
    "50000000-0000-4000-8000-000000000003", new Request("http://localhost/v1/messages"), config, {}, true, deadline.signal,
  )
  try {
    assert.equal(trace.upstreamDeadline, deadline.signal)
    assert.equal(trace.upstreamDeadline.aborted, true)
  } finally {
    trace.handlerSettled()
    await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text()
    await trace.finished
    deadline.dispose()
  }
})

test("an interrupted success deletion never publishes a complete partial recording", async (t) => {
  const trace = await failureTrace()
  const directory = await writeEarly(trace)
  const unlink = fs.unlink
  let removed = 0
  t.mock.method(fs, "unlink", async (file: PathLike) => {
    if (String(file).startsWith(`${directory}${path.sep}`)) {
      if (removed > 0) {
        throw Object.assign(new Error("fixture deletion interruption"), { code: "EACCES" })
      }

      removed++
    }

    return unlink(file)
  })
  trace.handlerSettled()
  assert.equal(await trace.captureResponse(Response.json({ stop_reason: "end_turn" })).text(), '{"stop_reason":"end_turn"}')
  await trace.finished
  assert.equal(removed, 1)
  assert.equal(trace.diagnosticSnapshot().capture.state, "incomplete")
  const manifest = JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8"))
  assert.notEqual(manifest.captureState, "complete")
  const { replayCapture } = await import("../../src/replay")
  assert.equal((await replayCapture(trace.requestId)).verdict, "INCOMPLETE")
})

const eventStream = (events: Array<unknown>): Response => new Response(
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } },
)

// One upstream pass of the current trace, read to the end.
const upstreamReply = async (path: string, upstreamRequestId: string, reply: Response): Promise<void> => {
  const response = await recordedFetch({ path, method: "POST", body: "{}", headers: {}, upstreamRequestId }, async () => reply)
  await response.text()
}

// A request's refusal entries, without the leading timestamp.
const refusalLines = async (requestId: string): Promise<Array<string>> => {
  await flushLogs()
  return (await readLogs())
    .split("\n")
    .filter((line) => line.includes(`request_id=${requestId} request refused`))
    .map((line) => line.slice(line.indexOf(" ") + 1))
}

const settle = async (trace: Awaited<ReturnType<typeof RequestTrace.create>>, response: Response): Promise<void> => {
  trace.handlerSettled()
  await trace.captureResponse(response).text()
  await trace.finished
}

const messagesRequest = (path = "/v1/messages"): Request => new Request(`http://localhost${path}`, { method: "POST" })

test("a refused request logs one error line and keeps its diagnostics, never its content", async () => {
  setLogLevel("info")
  log.level = -999
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000201", messagesRequest(), config, {}, true)
  trace.recordRequestShape({
    thinking_history: 2,
    thinking_unsigned: 2,
    thinking_replay: "text",
    thinking_replay_chars: 14,
    assistant_text_chars: 5,
    prior_refusals: 1,
  })

  await withRequestTrace(trace, () => upstreamReply("/chat/completions", "refused-chat", eventStream([
    { id: "chat_refusal", model: "claude-opus-5.5", choices: [{ index: 0, delta: { role: "assistant", reasoning_text: "PRIVATE_REASONING" } }] },
    { id: "chat_refusal", model: "claude-opus-5.5", choices: [{ index: 0, delta: { reasoning_opaque: "PRIVATE_SIGNATURE" } }] },
    {
      id: "chat_refusal",
      model: "claude-opus-5.5",
      choices: [{ index: 0, delta: { content: "PRIVATE_TEXT" }, finish_reason: "content_filter" }],
      usage: { prompt_tokens: 100, completion_tokens: 7 },
    },
  ])))
  await settle(trace, eventStream([
    { type: "message_start", message: { id: "msg_refusal", model: "claude-opus-5.5", content: [], usage: { input_tokens: 9, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "PRIVATE_REASONING" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ]))

  assert.deepEqual(await refusalLines(trace.requestId), [
    `error request_id=${trace.requestId} request refused path=/v1/messages upstream_path=/chat/completions upstream_request_id=refused-chat model=claude-opus-5.5 finish_reason=content_filter refusal_category=unreported output_tokens=7 reasoning_chars=17 text_chars=12 reasoning_signature=dropped thinking_history=2 thinking_unsigned=2 thinking_replay=text thinking_replay_chars=14 assistant_text_chars=5 prior_refusals=1`,
  ])
  const meta = JSON.parse(await fs.readFile(path.join(trace.captureDirectory!, "meta.json"), "utf8"))
  assert.deepEqual(meta.diagnostics, {
    exchange: 1,
    reasoning_chars: 17,
    text_chars: 12,
    reasoning_signature: "dropped",
    refusal_category: "unreported",
    thinking_history: 2,
    thinking_unsigned: 2,
    thinking_replay: "text",
    thinking_replay_chars: 14,
    assistant_text_chars: 5,
    prior_refusals: 1,
  })
  // The provider gave no category, so the outcome records none.
  assert.equal(meta.exchanges[0].outcome.refusal_category, undefined)
  assert.equal("reasoning_chars" in meta.exchanges[0].outcome, false)
  assert.doesNotMatch(`${await readLogs()}${JSON.stringify(meta)}`, /PRIVATE_/)
})

test("only a refusal that reaches the client is logged, naming the pass that refused", async () => {
  setLogLevel("info")
  log.level = -999
  const recovered = await RequestTrace.create("10000000-0000-4000-8000-000000000202", messagesRequest(), config, {}, false)
  await withRequestTrace(recovered, async () => {
    await upstreamReply("/responses", "search-refused", Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "PRIVATE_REFUSAL" }] }] }))
    await upstreamReply("/chat/completions", "chat-answered", Response.json({ id: "chat_ok", choices: [{ index: 0, message: { role: "assistant", content: "Fine" }, finish_reason: "stop" }] }))
  })
  await settle(recovered, Response.json({ stop_reason: "end_turn" }))
  assert.deepEqual(await refusalLines(recovered.requestId), [])

  const refused = await RequestTrace.create("10000000-0000-4000-8000-000000000203", messagesRequest(), config, {}, false)
  await withRequestTrace(refused, async () => {
    await upstreamReply("/responses", "search-answered", Response.json({ status: "completed", output: [] }))
    await upstreamReply("/chat/completions", "chat-refused", Response.json({ id: "chat_refusal", choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "content_filter" }] }))
  })
  await settle(refused, Response.json({ stop_reason: "refusal" }))
  const lines = await refusalLines(refused.requestId)
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, / upstream_path=\/chat\/completions upstream_request_id=chat-refused /)
  assert.match(lines[0]!, / reasoning_signature=absent$/)
})

test("a native refusal reports the provider category and a forwarded signature from populated block starts", async () => {
  setLogLevel("info")
  log.level = -999
  const events = [
    { type: "message_start", message: { id: "msg_native", model: "claude-opus-5-5", content: [], usage: { input_tokens: 3, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "abc", signature: "s" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "reasoning_extraction" } }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ]
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000204", messagesRequest(), config, {}, false)
  await withRequestTrace(trace, () => upstreamReply("/v1/messages", "native-refused", eventStream(events)))
  await settle(trace, eventStream(events))

  assert.deepEqual(await refusalLines(trace.requestId), [
    `error request_id=${trace.requestId} request refused path=/v1/messages upstream_path=/v1/messages upstream_request_id=native-refused model=claude-opus-5-5 stop_reason=refusal refusal_category=reasoning_extraction output_tokens=4 reasoning_chars=3 text_chars=0 reasoning_signature=forwarded`,
  ])
})

for (const [index, [name, reply]] of ([
  ["streamed refusal events", () => eventStream([{ type: "response.refusal.delta", delta: "PRIVATE_REFUSAL" }, { type: "response.completed", response: { status: "completed" } }])],
  ["refusal content", () => Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "PRIVATE_REFUSAL" }] }] })],
] as const).entries()) {
  test(`a Codex refusal signalled by ${name} logs one line without a signature verdict`, async () => {
    setLogLevel("info")
    log.level = -999
    const trace = await RequestTrace.create(`10000000-0000-4000-8000-00000000021${index}`, messagesRequest("/v1/responses"), config, {}, false)
    await settle(trace, reply())

    assert.deepEqual(await refusalLines(trace.requestId), [
      `error request_id=${trace.requestId} request refused path=/v1/responses refusal_category=unreported`,
    ])
  })
}

test("refusal counts cover every Chat choice, Messages JSON blocks, deltas and redacted thinking", async () => {
  setLogLevel("info")
  log.level = -999
  const chat = await RequestTrace.create("10000000-0000-4000-8000-000000000220", messagesRequest(), config, {}, false)
  await withRequestTrace(chat, async () => {
    await upstreamReply("/responses", "search-refused", Response.json({ status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }))
    await upstreamReply("/chat/completions", "chat-choices", Response.json({
      id: "chat_two",
      model: "claude-opus-5.5",
      choices: [
        { index: 0, message: { role: "assistant", content: "abc", reasoning_text: "xy" }, finish_reason: "stop" },
        { index: 1, message: { role: "assistant", content: "def", reasoning_opaque: "PRIVATE_SIGNATURE" }, finish_reason: "content_filter" },
      ],
    }))
  })
  await settle(chat, Response.json({ stop_reason: "refusal", content: [{ type: "thinking", thinking: "xy" }, { type: "text", text: "abcdef" }] }))
  const [chatLine] = await refusalLines(chat.requestId)
  // The later Chat pass refused in its second choice, so it is the one described.
  assert.match(chatLine ?? "", / upstream_request_id=chat-choices model=claude-opus-5.5 finish_reason=content_filter /)
  assert.match(chatLine ?? "", / reasoning_chars=2 text_chars=6 reasoning_signature=dropped$/)

  const streamed = await RequestTrace.create("10000000-0000-4000-8000-000000000222", messagesRequest(), config, {}, false)
  await withRequestTrace(streamed, () => upstreamReply("/v1/messages", "native-deltas", eventStream([
    { type: "message_start", message: { id: "msg_deltas", model: "claude-opus-5-5", content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "abcd" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "PRIVATE_SIGNATURE" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hello" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ])))
  await settle(streamed, Response.json({ stop_reason: "refusal", content: [{ type: "text", text: "hello" }] }))
  const [streamedLine] = await refusalLines(streamed.requestId)
  assert.match(streamedLine ?? "", / reasoning_chars=4 text_chars=5 reasoning_signature=dropped$/)

  const native = await RequestTrace.create("10000000-0000-4000-8000-000000000221", messagesRequest(), config, {}, false)
  await withRequestTrace(native, () => upstreamReply("/v1/messages", "native-json", Response.json({
    id: "msg_redacted",
    type: "message",
    model: "claude-opus-5-5",
    content: [{ type: "redacted_thinking", data: "PRIVATE_DATA" }, { type: "text", text: "hi" }],
    stop_reason: "refusal",
    usage: { output_tokens: 3 },
  })))
  await settle(native, eventStream([
    { type: "message_start", message: { id: "msg_redacted", model: "claude-opus-5-5", content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "zz" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "PRIVATE_SIGNATURE" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hi" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]))
  const [nativeLine] = await refusalLines(native.requestId)
  assert.match(nativeLine ?? "", / reasoning_chars=0 text_chars=2 reasoning_signature=forwarded$/)
  assert.doesNotMatch(await readLogs(), /PRIVATE_/)
})

test("a refusal entry describes the pass that refused, skipping discarded attempts", async () => {
  setLogLevel("info")
  log.level = -999
  const refusedChat = () => Response.json({ id: "chat_refused", choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "content_filter" }] })
  const answered = () => Response.json({ id: "msg_ok", type: "message", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" })

  const earlier = await RequestTrace.create("10000000-0000-4000-8000-000000000230", messagesRequest(), config, {}, false)
  await withRequestTrace(earlier, async () => {
    await upstreamReply("/chat/completions", "first-refused", refusedChat())
    await upstreamReply("/v1/messages", "later-answered", answered())
  })
  await settle(earlier, Response.json({ stop_reason: "refusal" }))
  assert.match((await refusalLines(earlier.requestId))[0] ?? "", / upstream_request_id=first-refused /)

  const retried = await RequestTrace.create("10000000-0000-4000-8000-000000000231", messagesRequest(), config, {}, false)
  await withRequestTrace(retried, async () => {
    const discarded = await recordedFetch({ path: "/chat/completions", method: "POST", body: "{}", headers: {}, upstreamRequestId: "discarded-refusal" }, async () => refusedChat())
    markDiscardedResponse(discarded)
    await discarded.text()
    await upstreamReply("/v1/messages", "kept-answer", answered())
  })
  await settle(retried, Response.json({ stop_reason: "refusal" }))
  assert.match((await refusalLines(retried.requestId))[0] ?? "", / upstream_request_id=kept-answer /)

  // No pass refused upstream, so the entry describes the last one that answered.
  const fallback = await RequestTrace.create("10000000-0000-4000-8000-000000000232", messagesRequest(), config, {}, false)
  await withRequestTrace(fallback, async () => {
    await upstreamReply("/v1/messages", "first-answer", answered())
    await upstreamReply("/chat/completions", "last-answer", Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] }))
  })
  await settle(fallback, Response.json({ stop_reason: "refusal" }))
  assert.match((await refusalLines(fallback.requestId))[0] ?? "", / upstream_request_id=last-answer /)
})

for (const [index, [name, reply]] of ([
  ["an HTTP error", () => Response.json({ type: "error", error: { type: "api_error", message: "PRIVATE_ERROR" } }, { status: 500 })],
  ["a stream error", () => eventStream([{ type: "error", error: { type: "overloaded_error", message: "PRIVATE_ERROR" } }])],
  ["a WebSearch error", () => Response.json({ stop_reason: "end_turn", content: [{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "unavailable" } }] })],
] as const).entries()) {
  test(`${name} that is not a refusal writes no refusal entry`, async () => {
    setLogLevel("info")
    log.level = -999
    const trace = await RequestTrace.create(`10000000-0000-4000-8000-00000000024${index}`, messagesRequest(), config, {}, false)
    await withRequestTrace(trace, () => upstreamReply("/chat/completions", "chat-ok", Response.json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] })))
    await settle(trace, reply())

    assert.deepEqual(await refusalLines(trace.requestId), [])
  })
}

test("a Codex refusal counts the native pass it came from without a signature verdict", async () => {
  setLogLevel("info")
  log.level = -999
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000250", messagesRequest("/v1/responses"), config, {}, false)
  await withRequestTrace(trace, () => upstreamReply("/v1/messages", "codex-native", eventStream([
    { type: "message_start", message: { id: "msg_codex", model: "claude-opus-5-5", content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "abc", signature: "PRIVATE_SIGNATURE" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ])))
  await settle(trace, eventStream([{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } }]))

  assert.deepEqual(await refusalLines(trace.requestId), [
    `error request_id=${trace.requestId} request refused path=/v1/responses upstream_path=/v1/messages upstream_request_id=codex-native model=claude-opus-5-5 stop_reason=refusal refusal_category=cyber output_tokens=4 reasoning_chars=3 text_chars=0`,
  ])
})

test("a refused Responses pass reports no counts, because that protocol is not counted", async () => {
  setLogLevel("info")
  log.level = -999
  const trace = await RequestTrace.create("10000000-0000-4000-8000-000000000251", messagesRequest(), config, {}, false)
  await withRequestTrace(trace, () => upstreamReply("/responses", "responses-refused", Response.json({
    status: "incomplete",
    incomplete_details: { reason: "content_filter" },
    output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
  })))
  await settle(trace, Response.json({ stop_reason: "refusal", content: [{ type: "text", text: "partial" }] }))

  assert.deepEqual(await refusalLines(trace.requestId), [
    `error request_id=${trace.requestId} request refused path=/v1/messages upstream_path=/responses upstream_request_id=responses-refused incomplete_reason=content_filter refusal_category=unreported`,
  ])
})

test("a capture records whether Copilot can have received a request whose connection failed", async () => {
  const trace = await failureTrace()
  const directory = failureDirectory(trace)
  const failures = [
    new TypeError("fetch failed", { cause: Object.assign(new Error("connect 10.0.0.1"), { code: "ECONNREFUSED", syscall: "connect" }) }),
    new TypeError("fetch failed", { cause: Object.assign(new Error("read"), { code: "ECONNRESET", syscall: "read" }) }),
    new TypeError("fetch failed"),
  ]
  await withRequestTrace(trace, async () => {
    for (const error of failures) {
      await assert.rejects(recordedFetch({ method: "POST", path: "/responses", headers: {}, upstreamRequestId: "fixture" }, async () => {
        throw error
      }))
    }
  })

  trace.handlerSettled()
  await trace.captureResponse(Response.json({}, { status: 502 })).text()
  await trace.finished
  const text = await fs.readFile(path.join(directory, "meta.json"), "utf8")
  const manifest = JSON.parse(text) as { exchanges: Array<{ delivery?: string }> }
  assert.deepEqual(manifest.exchanges.map((exchange) => exchange.delivery), ["undelivered", "unknown", undefined])
  assert.doesNotMatch(text, /10\.0\.0\.1/)
})

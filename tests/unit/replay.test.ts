import assert from "node:assert/strict"
import type { PathLike } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-replay-unit-"))
Object.assign(process.env, testHomeEnv(home))
process.env.CONSOLA_LEVEL = "0"

const { replayCapture } = await import("../../src/replay")
const { RequestTrace } = await import("../../src/lib/request-trace")
const { createServer } = await import("../../src/server")
const { withoutLogging, flushLogs } = await import("../../src/lib/log")
type CaptureManifest = import("../../src/lib/request-trace").CaptureManifest

let sequence = 0

// Captures a count_tokens request served by the real relay; `save` writes back
// a manifest that a test has changed.
const fixture = async () => {
  const id = `10000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`
  const config = { host: "localhost", port: 0, copilotBaseUrl: "https://fixture.invalid", copilotToken: "fixture-token", upstreamTimeoutMs: 1000, vsCodeVersion: "test" }
  const request = new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "PRIVATE_PROMPT" }] }),
  })
  const trace = await withoutLogging(() => RequestTrace.create(id, request, config, {}, true))

  await withoutLogging(async () => {
    const response = await createServer(config).fetch(trace.captureRequest(request))
    await trace.captureResponse(response).arrayBuffer()
    trace.handlerSettled()
    await trace.finished
  })

  const directory = trace.captureDirectory!
  const manifest = JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8")) as CaptureManifest
  const save = async () => fs.writeFile(path.join(directory, "meta.json"), JSON.stringify(manifest))
  return { id, directory, manifest, save }
}

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

test("request IDs resolve only the private captures date tree", async () => {
  const capture = await fixture()
  assert.equal((await replayCapture(capture.id)).verdict, "MATCH")
})

// On Windows, Node 22.13.1 reports dev 0 for a path stat and the volume serial number for a stat
// of the open handle, for the same file. Every path stat is made to look like that, whatever Node
// runs the test.
test("a capture written and replayed while path stats report dev 0 on Windows matches", { skip: process.platform !== "win32" }, async (t) => {
  const lstat = fs.lstat
  t.mock.method(fs, "lstat", async (target: PathLike) => {
    const stat = await lstat(target)
    stat.dev = 0
    return stat
  })

  const capture = await fixture()
  assert.equal((await replayCapture(capture.id)).verdict, "MATCH")
})

test("slot-based format 1 is diagnosed before reading exchange bodies", async () => {
  const capture = await fixture()
  await fs.writeFile(path.join(capture.directory, "meta.json"), JSON.stringify({
    ...capture.manifest, format: 1, runtime: { modelRouting: { gptModel: "primary", opusModel: "secondary" } },
  }))
  await fs.unlink(path.join(capture.directory, "client-request.bin"))

  const result = await replayCapture(capture.directory)
  assert.equal(result.verdict, "MALFORMED")
  assert.match(result.differences[0].reason, /format 1.*replay.*record/i)
})

for (const [name, mutate] of [
  ["unsupported format", (manifest: CaptureManifest) => {
    (manifest as unknown as { format: number }).format = 999
  }],
  ["unsafe request path", (manifest: CaptureManifest) => {
    manifest.path = "//PRIVATE_HOST/v1/messages"
  }],
  ["path traversal", (manifest: CaptureManifest) => {
    manifest.request.file = "../client-request.bin"
  }],
  ["unexpected basename", (manifest: CaptureManifest) => {
    manifest.request.file = "copilot_token.json"
  }],
  ["wrong byte count", (manifest: CaptureManifest) => {
    manifest.request.bytes++
  }],
  ["wrong chunk total", (manifest: CaptureManifest) => {
    manifest.request.chunks = [1]
  }],
  ["negative chunk", (manifest: CaptureManifest) => {
    manifest.request.chunks = [-1, manifest.request.bytes + 1]
  }],
  ["invalid policy", (manifest: CaptureManifest) => {
    manifest.config.upstreamTimeoutMs = -1
  }],
  ["invalid routing", (manifest: CaptureManifest) => {
    manifest.runtime.selectedModelIds = [""]
  }],
  ["invalid catalog", (manifest: CaptureManifest) => {
    manifest.runtime.models = [["bad", { limits: { max_output_tokens: -1 } }]]
  }],
] as const) {
  test(`rejects ${name} before handling a request`, async () => {
    const capture = await fixture()
    mutate(capture.manifest)
    await capture.save()

    const result = await replayCapture(capture.directory)

    assert.equal(result.verdict, "MALFORMED")
    assert.equal(result.exitCode, 1)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROMPT|PRIVATE_HOST/)
  })
}

for (const item of ["meta.json", "client-request.bin", "directory"] as const) {
  test(`rejects symlinked ${item}`, async (t) => {
    const capture = await fixture()
    const original = item === "directory" ? capture.directory : path.join(capture.directory, item)
    const destination = `${original}.real`
    await fs.rename(original, destination)
    try {
      await fs.symlink(destination, original, item === "directory" ? "junction" : "file")
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("File symlinks require Windows developer mode")
        return
      }

      throw error
    }

    assert.equal((await replayCapture(capture.directory)).verdict, "MALFORMED")
  })
}

for (const state of ["pending", "cancelled", "error"] as const) {
  test(`complete-labelled captures with ${state} bodies are INCOMPLETE`, async () => {
    const capture = await fixture()
    capture.manifest.request.state = state
    await capture.save()

    const result = await replayCapture(capture.directory)

    assert.equal(result.verdict, "INCOMPLETE")
    assert.equal(result.exitCode, 2)
  })
}

test("rejects a symlinked parent between a capture root and its directory", async () => {
  const capture = await fixture()
  const alias = path.join(home, "date-alias")
  await fs.symlink(path.dirname(capture.directory), alias, "junction")

  assert.equal((await replayCapture(path.join(alias, path.basename(capture.directory)))).verdict, "MALFORMED")
})

test("declared incomplete captures report INCOMPLETE even when chunk totals were truncated", async () => {
  const capture = await fixture()
  capture.manifest.captureState = "incomplete"
  capture.manifest.captureError = "capture_queue_limit"
  capture.manifest.request.chunks = []
  await capture.save()

  assert.equal((await replayCapture(capture.directory)).verdict, "INCOMPLETE")
})

test("an invalid manifest is malformed rather than a missing capture", async () => {
  const directory = await fs.mkdtemp(path.join(home, "malformed-"))
  await fs.writeFile(path.join(directory, "meta.json"), "PRIVATE_INVALID_JSON")

  const result = await replayCapture(directory)

  assert.equal(result.verdict, "MALFORMED")
  assert.equal(result.exitCode, 1)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_INVALID_JSON/)
})

test("missing captures return an exit-1 result without exposing the target", async () => {
  const result = await replayCapture(path.join(home, "PRIVATE_CAPTURE_NAME"))

  assert.equal(result.verdict, "MISSING")
  assert.equal(result.exitCode, 1)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CAPTURE_NAME/)
})

test("UUID lookup finds failure captures and rejects cross-root ambiguity", async () => {
  const capture = await fixture()
  const destination = capture.directory.replace(`${path.sep}captures${path.sep}`, `${path.sep}failures${path.sep}`)
  await fs.mkdir(path.dirname(destination), { recursive: true })
  await fs.rename(capture.directory, destination)
  assert.equal((await replayCapture(capture.id)).verdict, "MATCH")
  await fs.cp(destination, capture.directory, { recursive: true })
  assert.equal((await replayCapture(capture.id)).verdict, "MALFORMED")
})

test("UUID lookup skips a missing debug root but rejects symlinked failure roots", { skip: process.platform === "win32" }, async () => {
  const capture = await fixture()
  const debugRoot = path.dirname(path.dirname(capture.directory))
  const failureRoot = path.join(path.dirname(debugRoot), "failures")
  const destination = capture.directory.replace(`${path.sep}captures${path.sep}`, `${path.sep}failures${path.sep}`)
  await fs.mkdir(path.dirname(destination), { recursive: true })
  await fs.rename(capture.directory, destination)
  await fs.rename(debugRoot, `${debugRoot}-saved`)
  try {
    assert.equal((await replayCapture(capture.id)).verdict, "MATCH")
    await fs.rename(failureRoot, `${failureRoot}-saved`)
    await fs.symlink(`${failureRoot}-saved`, failureRoot, "dir")
    try {
      assert.equal((await replayCapture(capture.id)).verdict, "MALFORMED")
    } finally {
      await fs.unlink(failureRoot)
      await fs.rename(`${failureRoot}-saved`, failureRoot)
    }
  } finally {
    await fs.rename(`${debugRoot}-saved`, debugRoot)
  }
})

test("complete failed count_tokens captures replay offline while Responses remain inspection-only", async () => {
  const { paths } = await import("../../src/lib/paths")
  const { formatLogDate } = await import("../../src/lib/paths")
  const config = { host: "localhost", port: 0, copilotBaseUrl: "http://127.0.0.1:1", copilotToken: "fixture-token", upstreamTimeoutMs: 1000, vsCodeVersion: "test" }
  for (const route of ["/v1/messages/count_tokens", "/v1/responses"]) {
    const response = await createServer(config).fetch(new Request(`http://localhost${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"gpt-6.2-astra","messages":null}',
    }))
    assert.equal(response.status, 400)
    await response.text()
    const { flushCaptures } = await import("../../src/lib/request-trace")
    await flushCaptures()
    const id = response.headers.get("x-copilot-relay-request-id")!
    const directory = path.join(paths.appDir, "failures", formatLogDate(new Date()), id)
    const manifest = JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8"))
    assert.equal(manifest.captureState, "complete")
    assert.equal(manifest.status, 400)
    const result = await replayCapture(id)
    assert.equal(result.verdict, route === "/v1/responses" ? "MALFORMED" : "MATCH")
  }
})

test("count_tokens fallback preserves the caught failure while its complete response still replays", async () => {
  const { withTraceObserver } = await import("../../src/lib/request-trace")
  let trace: import("../../src/lib/request-trace").RequestTrace | undefined
  const response = await withTraceObserver((value) => {
    trace = value
  }, () => createServer({ host: "localhost", port: 0, copilotBaseUrl: "http://127.0.0.1:1", copilotToken: "fixture-token", upstreamTimeoutMs: 1000, vsCodeVersion: "test" }).fetch(new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{",
  })))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { input_tokens: 1 })
  assert.ok(trace)
  await trace.finished
  assert.equal(trace.diagnosticSnapshot().capture.state, "complete")
  assert.equal((await replayCapture(trace.requestId)).verdict, "MATCH")
})

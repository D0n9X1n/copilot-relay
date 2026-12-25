import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { readLogs } from "../fixtures/logs"
import { unicodeTerminal } from "../fixtures/network"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// The relay runs in this process against a local stand-in for Copilot; the command runs in a child.
// paths.ts resolves the home directory when it loads, so it is redirected first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-usage-totals-command-"))
Object.assign(process.env, testHomeEnv(home))
process.env.CONSOLA_LEVEL = "0"

const { createServer } = await import("../../src/server")
const { parseCompletionLine } = await import("../../src/lib/cache-report")
const { flushCaptures } = await import("../../src/lib/request-trace")
const { flushLogs } = await import("../../src/lib/log")
const { paths } = await import("../../src/lib/paths")
const { runtimeState } = await import("../../src/lib/state")
const { startUsageTotals, stopUsageTotals } = await import("../../src/lib/usage-totals")

const entry = new URL("../../src/main.ts", import.meta.url)
const networkFixture = new URL("../fixtures/network.ts", import.meta.url)
const cwd = fileURLToPath(new URL("../../", import.meta.url))

// The usage each route reports for the same call: 1,000 input tokens, 800 of them cached.
const replies: Record<string, unknown> = {
  "/v1/messages": {
    id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
    usage: { input_tokens: 150, output_tokens: 10, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 },
  },
  "/chat/completions": {
    id: "chat_1", created: 1, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010, prompt_tokens_details: { cached_tokens: 800 } },
  },
  "/responses": {
    id: "resp_1", status: "completed", output: [], usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 800 } },
  },
}

const upstream = createHttpServer(async (request, response) => {
  let body = ""
  for await (const chunk of request) {
    body += String(chunk)
  }

  const { model } = JSON.parse(body) as { model: string }
  response.setHeader("content-type", "application/json")
  response.end(JSON.stringify({ ...replies[request.url ?? ""] as object, model }))
})
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
const address = upstream.address()
assert.ok(address && typeof address === "object")
const baseUrl = `http://127.0.0.1:${address.port}`

test.after(async () => {
  await stopUsageTotals()
  await flushCaptures()
  await flushLogs()
  upstream.closeAllConnections()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  await fs.rm(home, { recursive: true, force: true })
})

const price = { input: 4, output: 20, cache: 0.4, cacheWrite: 5 }
const models = ["claude-native", "claude-chat", "gpt-codex", "gpt-multiplier"]
runtimeState.modelRouting = { models }

const app = createServer({
  copilotBaseUrl: baseUrl,
  copilotToken: "fixture-only",
  host: "127.0.0.1",
  port: 0,
  upstreamTimeoutMs: 10_000,
  vsCodeVersion: "test",
  modelCatalog: {
    baseUrl,
    models: new Map([
      ["claude-native", { type: "chat", supportedEndpoints: ["/v1/messages"], price }],
      ["claude-chat", { type: "chat", supportedEndpoints: ["/chat/completions"], price }],
      ["gpt-codex", { type: "chat", supportedEndpoints: ["/responses"], price }],
      ["gpt-multiplier", { type: "chat", supportedEndpoints: ["/responses"], multiplier: 1 }],
    ]),
  },
})

const post = async (route: string, body: unknown): Promise<void> => {
  const response = await app.fetch(new Request(`http://localhost${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))
  const text = await response.text()
  assert.equal(response.status, 200, text)
}

const claudeTurn = (model: string) => ({ model, max_tokens: 64, messages: [{ role: "user", content: "PRIVATE_PROMPT" }] })
const codexTurn = (model: string) => ({ model, input: "PRIVATE_PROMPT" })

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

// Every file under the home, with its content.
const snapshot = async (): Promise<Array<string>> => {
  const items = await fs.readdir(home, { withFileTypes: true, recursive: true })
  return await Promise.all(items.filter((item) => item.isFile()).map(async (item) => {
    const file = path.join(item.parentPath, item.name)
    return `${file}: ${await fs.readFile(file, "utf8")}`
  }))
}

// Runs `copilot-relay <args>` in a child in which any network call throws.
const run = async (...args: Array<string>): Promise<CliResult> => {
  const before = await snapshot()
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
      env: { ...process.env, ...unicodeTerminal, NO_COLOR: "1" },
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

  // The command only reads: no file appears, changes or goes away, the log and config included.
  assert.deepEqual(await snapshot(), before)
  assert.doesNotMatch(result.stdout + result.stderr, /UNEXPECTED_NETWORK_ACCESS/)
  return result
}

test("without totals the command says why in one line and exits 0", async () => {
  const result = await run("usage", "--by", "model")

  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, "No usage in the last 30 days. An updated relay records it once restarted.\n")
  assert.deepEqual(JSON.parse((await run("usage", "--by", "day", "--json")).stdout), [])
})

test("the relay prices each finished call, and the report counts what it logged on every route", async () => {
  startUsageTotals()
  await post("/v1/messages", claudeTurn("claude-native"))
  await post("/v1/messages", claudeTurn("claude-chat"))
  await post("/v1/responses", codexTurn("gpt-codex"))
  await post("/v1/responses", codexTurn("gpt-multiplier"))
  await flushCaptures()
  await stopUsageTotals()
  await flushLogs()

  const logged = (await readLogs()).split("\n").flatMap((line) => parseCompletionLine(line) ?? [])
  // Messages: 150 input, 800 read, 50 written. The other routes: 200 input, 800 read. All: 10 output.
  assert.deepEqual(logged.map((call) => [call.model, call.route, call.costUsd]), [
    ["claude-native", "/v1/messages", 0.00137],
    ["claude-chat", "/chat/completions", 0.00132],
    ["gpt-codex", "/responses", 0.00132],
    ["gpt-multiplier", "/responses", undefined],
  ])
  assert.doesNotMatch(await fs.readFile(paths.usagePath, "utf8"), /PRIVATE_PROMPT|msg_1/)

  // The totals outlive the logs they were counted beside.
  await fs.rm(paths.logsDir, { recursive: true, force: true })
  const result = await run("usage", "--by", "model", "--json")

  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [
    { model: "claude-native", requests: 1, uncachedInputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 50, outputTokens: 10, estimatedCostUsd: 0.00137, unpricedRequests: 0 },
    { model: "claude-chat", requests: 1, uncachedInputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 10, estimatedCostUsd: 0.00132, unpricedRequests: 0 },
    { model: "gpt-codex", requests: 1, uncachedInputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 10, estimatedCostUsd: 0.00132, unpricedRequests: 0 },
    { model: "gpt-multiplier", requests: 1, uncachedInputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 10, estimatedCostUsd: null, unpricedRequests: 1 },
  ])
})

test("a flag the report cannot use and an unreadable totals file exit 1 with one line", async () => {
  const flag = await run("usage", "--since", "2d")
  assert.equal(flag.code, 1)
  assert.equal(flag.stdout, "")
  assert.match(flag.stderr, /^--since needs --by\..*\n$/)

  await fs.writeFile(paths.usagePath, "PRIVATE_DAMAGED")
  const damaged = await run("usage", "--by", "day")
  assert.equal(damaged.code, 1)
  assert.match(damaged.stderr, /^~.*usage\.json is not a usage totals file this version can read\.\n$/)
})

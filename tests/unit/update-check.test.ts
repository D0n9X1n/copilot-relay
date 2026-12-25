import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import test from "node:test"

import { Agent, type Dispatcher } from "undici"

import { paths } from "../../src/lib/paths"
import { findNewerVersion, npmRegistry } from "../../src/lib/update-check"
import { appVersion } from "../../src/lib/version"
import { startRecordingProxy } from "../fixtures/network"

const realFetch = npmRegistry.fetchLatest
const enabled = { updateCheck: true, upstreamProxy: undefined }
const statePath = path.join(paths.appDir, "update-check.json")
const minute = 60_000
const start = Date.UTC(2026, 11, 24)

// Answers in order; a request past the last answer fails the test.
const answerWith = (...answers: unknown[]): { asked: number } => {
  const registry = { asked: 0 }
  npmRegistry.fetchLatest = async () => {
    registry.asked++
    assert.ok(registry.asked <= answers.length, "npm was asked again")
    const answer = answers[registry.asked - 1]
    if (answer instanceof Error) {
      throw answer
    }

    return answer
  }

  return registry
}

test.beforeEach(async () => {
  await fs.rm(paths.appDir, { recursive: true, force: true })
  await fs.mkdir(paths.appDir, { recursive: true })
})

test("npm is asked at most once a day, and the saved answer is compared with the installed version each time", async () => {
  const registry = answerWith({ version: "1.1.0" }, { version: "1.2.0" })

  assert.equal(await findNewerVersion(enabled, "1.0.0", start), "1.1.0")
  assert.equal(await findNewerVersion(enabled, "1.0.0", start + 23 * 60 * minute), "1.1.0")
  assert.equal(await findNewerVersion(enabled, "1.1.0", start + 23 * 60 * minute), undefined)
  assert.equal(registry.asked, 1)
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(statePath)).mode & 0o777, 0o600)
  }

  assert.equal(await findNewerVersion(enabled, "1.0.0", start + 24 * 60 * minute), "1.2.0")
  assert.equal(registry.asked, 2)
})

test("a failed check is silent, keeps the last answer and also waits a day", async () => {
  const registry = answerWith({ version: "1.1.0" }, new Error("offline"))
  const day = 24 * 60 * minute
  await findNewerVersion(enabled, "1.0.0", start)

  assert.equal(await findNewerVersion(enabled, "1.0.0", start + day), "1.1.0")
  assert.equal(await findNewerVersion(enabled, "1.0.0", start + 2 * day - minute), "1.1.0")
  assert.equal(registry.asked, 2)
})

test("a cache file that is a link is neither read nor written through, and npm is not asked", async (t) => {
  answerWith()
  const target = path.join(paths.appDir, "config.yaml")
  try {
    await fs.symlink(target, statePath)
  } catch {
    t.skip("this system does not let the test create a link")
    return
  }

  // Before and after the link's target exists.
  assert.equal(await findNewerVersion(enabled, "1.0.0", start), undefined)
  await assert.rejects(fs.stat(target), { code: "ENOENT" })
  const original = JSON.stringify({ checkedAt: start, latest: "1.1.0" })
  await fs.writeFile(target, original)
  assert.equal(await findNewerVersion(enabled, "1.0.0", start), undefined)
  assert.equal(await fs.readFile(target, "utf8"), original)
  assert.ok((await fs.lstat(statePath)).isSymbolicLink())
})

test("a clock that moved back does not hold the next check off for longer than a day", async () => {
  const registry = answerWith({ version: "1.1.0" }, { version: "1.2.0" })
  await findNewerVersion(enabled, "1.0.0", start + 365 * 24 * 60 * minute)

  assert.equal(await findNewerVersion(enabled, "1.0.0", start), "1.2.0")
  assert.equal(registry.asked, 2)
})

test("npm is not asked when the check is off, nothing can be saved, or the installed version is unknown", async () => {
  answerWith()
  assert.equal(await findNewerVersion({ ...enabled, updateCheck: false }, "1.0.0", start), undefined)
  assert.equal(await findNewerVersion(enabled, "unknown", start), undefined)
  assert.deepEqual(await fs.readdir(paths.appDir), [])

  await fs.mkdir(statePath)
  assert.equal(await findNewerVersion(enabled, "1.0.0", start), undefined)

  // `status` before the first start creates nothing.
  await fs.rm(paths.appDir, { recursive: true })
  assert.equal(await findNewerVersion(enabled, "1.0.0", start), undefined)
  await assert.rejects(fs.stat(paths.appDir), { code: "ENOENT" })
})

for (const [latest, installed, offered] of [
  ["1.0.1", "1.0.0", true],
  ["1.10.0", "1.9.9", true],
  ["2.0.0", "10.0.0", false],
  ["1.0.0", "1.0.0", false],
  ["1.0.0", "1.0.1", false],
  ["1.1.0-rc.1", "1.0.0", false],
  ["1.1.0-rc.1", "1.0.0-rc.1", true],
  ["1.1.0-rc.10", "1.1.0-rc.9", true],
  ["1.1.0-rc.1", "1.1.0-rc.1.1", false],
  ["1.1.0-beta", "1.1.0-1", true],
  ["1.1.0", "1.1.0-rc.2", true],
  ["1.1.0-rc.2", "1.1.0", false],
] as const) {
  test(`${latest} is ${offered ? "" : "not "}offered to ${installed}`, async () => {
    answerWith({ version: latest })
    assert.equal(await findNewerVersion(enabled, installed, start), offered ? latest : undefined)
  })
}

test("only a strict version string is accepted, from npm and from the saved file", async () => {
  const untrusted = ["9.0.0\n", "v9.0.0", "9.0", "09.0.0", "9.0.0+build", "9.0.0-", "9.0.0-\u001b[31m", "9.0.0; rm -rf ~", ` 9.0.0`, `9.0.0-${"x".repeat(500)}`, 9, null]
  for (const answer of [...untrusted.map((version) => ({ version })), undefined, null, "9.0.0", []]) {
    await fs.rm(statePath, { force: true })
    answerWith(answer)
    assert.equal(await findNewerVersion(enabled, "1.0.0", start), undefined, JSON.stringify(answer))
  }

  answerWith(new Error("offline"))
  await fs.writeFile(statePath, JSON.stringify({ checkedAt: start, latest: "9.0.0\u001b[2K" }))
  assert.equal(await findNewerVersion(enabled, "1.0.0", start), undefined)

  await fs.writeFile(statePath, "{broken")
  answerWith({ version: "1.1.0" })
  assert.equal(await findNewerVersion(enabled, "1.0.0", start), "1.1.0")
})

test("the request is a plain GET that says nothing about this install, and a silent registry is given up on", async (t) => {
  npmRegistry.fetchLatest = realFetch
  let answer = true
  const received: Array<{ method?: string; url?: string; headers: object }> = []
  const registry = createServer(({ method, url, headers }, response) => {
    received.push({ method, url, headers })
    if (answer) {
      response.end(JSON.stringify({ version: "999.0.0" }))
    }
  })
  await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve))
  const address = registry.address()
  assert.ok(address && typeof address !== "string")

  // Every connection goes to this server, whatever host the relay asked for.
  const dispatch = Agent.prototype.dispatch
  const origins: string[] = []
  Agent.prototype.dispatch = function (this: Agent, options: Agent.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    origins.push(String(options.origin))
    return dispatch.call(this, { ...options, origin: `http://127.0.0.1:${address.port}` }, handler)
  }

  t.after(async () => {
    Agent.prototype.dispatch = dispatch
    registry.closeAllConnections()
    await new Promise<void>((resolve) => registry.close(() => resolve()))
  })

  assert.equal(await findNewerVersion(enabled, appVersion, start), "999.0.0")
  assert.deepEqual(origins, ["https://registry.npmjs.org"])
  assert.deepEqual([received[0].method, received[0].url], ["GET", "/copilot-relay/latest"])
  const { host: _host, ...headers } = received[0].headers as Record<string, string>
  assert.deepEqual(Object.keys(headers).sort(), ["accept", "accept-encoding", "accept-language", "connection", "sec-fetch-mode", "user-agent"])
  assert.equal(headers["user-agent"], "node")
  assert.ok(!JSON.stringify(headers).includes(appVersion))
  assert.equal(npmRegistry.gaveUp(), false)

  answer = false
  const began = performance.now()
  assert.equal(await findNewerVersion(enabled, "999.0.0", start + 24 * 60 * minute), undefined)
  const waited = performance.now() - began
  assert.ok(waited > 1_500 && waited < 10_000, `${waited}ms`)
  assert.equal(npmRegistry.gaveUp(), true)
})

test("the time limit covers the cache file as well as the request", async (t) => {
  answerWith()
  t.mock.method(fs, "realpath", () => new Promise(() => {}))
  // AbortSignal.timeout does not keep the process alive by itself.
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))

  const outcome = await Promise.race([
    findNewerVersion(enabled, "1.0.0", start),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 8_000).unref()),
  ])
  assert.equal(outcome, undefined)
})

test("the check goes through upstreamProxy", async (t) => {
  npmRegistry.fetchLatest = realFetch
  const proxy = await startRecordingProxy({ refuseAll: true })
  t.after(() => proxy.close())

  assert.equal(await findNewerVersion({ updateCheck: true, upstreamProxy: proxy.url }, "1.0.0", start), undefined)
  assert.deepEqual(proxy.records.map(({ method, target }) => [method, target]), [["CONNECT", "registry.npmjs.org:443"]])
})

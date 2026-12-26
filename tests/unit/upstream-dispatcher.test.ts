import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { inspect } from "node:util"

import {
  closedPort,
  redirectGitHubTo,
  refuseExternalConnections,
  replyJson,
  startEchoingProxy,
  startFakeGitHub,
  startRecordingProxy,
  withProxyEnvironment,
} from "../fixtures/network"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-dispatcher-test-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const {
  buildUpstreamDispatcher,
  configureUpstreamDispatcher,
  fetchUpstream,
  getUpstreamDispatcher,
} = await import("../../src/lib/upstream-dispatcher")
const { setupProxyAuth } = await import("../../src/lib/auth")
const { flushLogs, withoutConsoleLogging, withoutLogging } = await import("../../src/lib/log")
const { paths } = await import("../../src/lib/paths")
type ProxyConfig = import("../../src/lib/config").ProxyConfig

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

// Why: until a command has read its config, every upstream call connects directly, whatever
// proxy variables are set.
test("upstream calls connect directly until a command configures the dispatcher", async (t) => {
  const proxy = await startRecordingProxy()
  const github = await startFakeGitHub((_url, _request, response) => replyJson(response, {}))
  t.after(async () => {
    await proxy.close()
    await github.close()
  })

  await withProxyEnvironment({ HTTP_PROXY: proxy.url }, async () => {
    await (await getUpstreamDispatcher().fetch(`${github.origin}/api.github.com/user`)).text()
  })

  assert.deepEqual(proxy.records, [])
  assert.equal(github.requests.length, 1)
})

// Why: NO_PROXY keeps an internal host off the proxy. A host missed here would send its traffic to a
// proxy that may not reach it, and a host matched by mistake would bypass a proxy that must see it.
test("NO_PROXY exempts a host, its subdomains and one port, and nothing else", async (t) => {
  const proxy = await startRecordingProxy({ refuseAll: true })
  const restoreConnections = refuseExternalConnections()
  t.after(async () => {
    restoreConnections()
    await proxy.close()
  })

  const cases: Array<{ noProxy: string; url: string; proxied: boolean }> = [
    { noProxy: "", url: "https://copilot.test/", proxied: true },
    { noProxy: "*", url: "https://copilot.test/", proxied: false },
    { noProxy: "copilot.test", url: "https://copilot.test/", proxied: false },
    { noProxy: "Copilot.Test", url: "https://api.copilot.test/", proxied: false },
    { noProxy: ".copilot.test", url: "https://copilot.test/", proxied: false },
    { noProxy: "*.copilot.test", url: "https://api.copilot.test/", proxied: false },
    { noProxy: "other.test copilot.test", url: "https://copilot.test/", proxied: false },
    { noProxy: "other.test,copilot.test:443", url: "https://copilot.test/", proxied: false },
    { noProxy: "copilot.test:8443", url: "https://copilot.test/", proxied: true },
    { noProxy: "pilot.test", url: "https://copilot.test/", proxied: true },
    { noProxy: "[::1]", url: "https://[::1]:1/", proxied: false },
  ]

  for (const { noProxy, url, proxied } of cases) {
    const before = proxy.records.length
    await withProxyEnvironment({ HTTPS_PROXY: proxy.url, NO_PROXY: noProxy }, () =>
      assert.rejects(buildUpstreamDispatcher("env").fetch(url), { message: "fetch failed" }))
    assert.equal(proxy.records.length - before, proxied ? 1 : 0, `NO_PROXY=${noProxy} ${url}`)
  }
})

// Why: a proxy set for http alone has always served https upstreams too, and Copilot is one.
test("HTTP_PROXY serves an https upstream when HTTPS_PROXY is not set", async (t) => {
  const proxy = await startRecordingProxy({ refuseAll: true })
  t.after(() => proxy.close())

  await withProxyEnvironment({ HTTP_PROXY: proxy.url }, () =>
    assert.rejects(buildUpstreamDispatcher("env").fetch("https://copilot.test/")))

  assert.deepEqual(proxy.records.map(({ method, target }) => [method, target]), [["CONNECT", "copilot.test:443"]])
})

// Why: with upstreamProxy: env the proxy URL comes from the environment and can carry a password.
// This error reaches the terminal and the log.
test("a malformed proxy variable is reported by rule, never by value", async () => {
  for (const value of ["http://user:SECRET_SENTINEL@[bad", "http://user:SECRET_SENTINEL%ZZ@proxy.example", "socks5://user:SECRET_SENTINEL@proxy.example"]) {
    // Windows has one variable for both spellings and may report either.
    await withProxyEnvironment({ HTTP_PROXY: "http://proxy.example", HTTPS_PROXY: value }, () => assert.throws(
      () => buildUpstreamDispatcher("env"),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /^Invalid https_proxy: .*only http:\/\/ and https:\/\/ proxies work/i)
        assert.doesNotMatch(inspect(error), /SECRET_SENTINEL/)
        return true
      },
    ))
  }
})

// Every upstreamProxy hint this process has written to its log files.
const hintLines = async (): Promise<Array<string>> => {
  await flushLogs()
  const names = await fs.readdir(paths.logsDir).catch(() => [])
  const contents = await Promise.all(names.map((name) => fs.readFile(path.join(paths.logsDir, name), "utf8")))
  return contents.join("\n").split("\n").filter((line) => line.includes("upstreamProxy is empty"))
}

// Why: upstreamProxy defaults to empty, so after an upgrade an install that relied on HTTPS_PROXY
// connects directly. Where only the proxy reaches the internet, that fails without a response and
// nothing says why; the hint names the fix. Once per process, and never for a configured proxy or
// a cancelled request, which are different failures.
//
// Why: models --deep runs its probes under withoutLogging, where log.error writes nothing.
// A failure there must leave the hint for a later one. This uses the real logger and reads the log
// file, because a mocked log.error never sees the suppression. withoutConsoleLogging only keeps the
// hint off the test output; the file still gets it.
test("a direct failure while a proxy variable is set logs the upstreamProxy hint once", async () => {
  const unreachable = `http://127.0.0.1:${await closedPort()}/models`

  await withoutConsoleLogging(async () => {
    await withProxyEnvironment({ HTTPS_PROXY: "http://proxy.example:3128" }, async () => {
      configureUpstreamDispatcher(`http://127.0.0.1:${await closedPort()}`)
      await assert.rejects(fetchUpstream(unreachable, {}))
      assert.deepEqual(await hintLines(), [], "a configured proxy failed, not an ignored one")

      configureUpstreamDispatcher(undefined)
      await assert.rejects(fetchUpstream(unreachable, { signal: AbortSignal.abort() }), { name: "AbortError" })
      assert.deepEqual(await hintLines(), [], "a cancelled request is not a connection failure")

      await withoutLogging(() => assert.rejects(fetchUpstream(unreachable, {})))
      assert.deepEqual(await hintLines(), [], "a failure under withoutLogging writes nothing")

      await assert.rejects(fetchUpstream(unreachable, {}))
      await assert.rejects(fetchUpstream(unreachable, {}))
    })
  })

  const hints = await hintLines()
  assert.equal(hints.length, 1, "the failure under withoutLogging used up the hint")
  assert.match(hints[0], /HTTPS_PROXY or HTTP_PROXY is set, but upstreamProxy is empty/)
  assert.match(hints[0], /set upstreamProxy: env in .+config\.yaml/)
})

// Why: the global fetch ignores the relay's dispatcher, and with it upstreamProxy, so sign-in
// through it would not follow the relay's proxy setting. Device login, the token poll, the Copilot token exchange and
// the user lookup must all go through the dispatcher every Copilot call uses.
test("GitHub sign-in uses the shared upstream dispatcher", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("GitHub must not be called through the global fetch")
  })
  configureUpstreamDispatcher(undefined)

  const github = await startFakeGitHub((url, _request, response) => {
    if (url.href === "https://github.com/login/device/code") {
      replyJson(response, {
        device_code: "DEVICE_FIXTURE",
        expires_in: 600,
        interval: 0,
        user_code: "USER-FIXTURE",
        verification_uri: "https://github.com/login/device",
      })
    } else if (url.href === "https://github.com/login/oauth/access_token") {
      replyJson(response, { access_token: "github-token-fixture" })
    } else if (url.href === "https://api.github.com/copilot_internal/v2/token") {
      replyJson(response, { token: "copilot-token-fixture", refresh_in: 3600 })
    } else if (url.href === "https://api.github.com/user") {
      replyJson(response, { login: "fixture-user" })
    } else {
      replyJson(response, {}, 404)
    }
  })
  const redirect = redirectGitHubTo(github.origin)
  const restoreConnections = refuseExternalConnections()
  t.after(async () => {
    restoreConnections()
    redirect.restore()
    await github.close()
  })

  const config: ProxyConfig = {
    copilotBaseUrl: "http://127.0.0.1:1",
    copilotToken: undefined,
    host: "127.0.0.1",
    port: 0,
    upstreamTimeoutMs: 5000,
    vsCodeVersion: "1.99.3",
  }
  const session = await setupProxyAuth(config, { force: true, onDeviceCode: () => {} })

  assert.equal(await session.githubLogin, "fixture-user")
  assert.equal(config.copilotToken, "copilot-token-fixture")

  const sent = redirect.calls.map((call) => `${call.method} ${call.url}`)
  assert.deepEqual(sent, [
    "POST https://github.com/login/device/code",
    "POST https://github.com/login/oauth/access_token",
    "GET https://api.github.com/copilot_internal/v2/token",
    "GET https://api.github.com/user",
  ])
  for (const call of redirect.calls) {
    assert.equal(call.client, getUpstreamDispatcher())
  }

  assert.deepEqual(github.requests, sent)
})

// Why: the login is only printed once the relay listens, so startup's upstream checks must not
// wait for GitHub's user lookup.
test("sign-in returns before the GitHub user lookup answers", async (t) => {
  configureUpstreamDispatcher(undefined)
  const userRequested = Promise.withResolvers<void>()
  const releaseUser = Promise.withResolvers<void>()
  const github = await startFakeGitHub(async (url, _request, response) => {
    if (url.href === "https://github.com/login/device/code") {
      replyJson(response, {
        device_code: "DEVICE_FIXTURE",
        expires_in: 600,
        interval: 0,
        user_code: "USER-FIXTURE",
        verification_uri: "https://github.com/login/device",
      })
    } else if (url.href === "https://github.com/login/oauth/access_token") {
      replyJson(response, { access_token: "github-token-fixture" })
    } else if (url.href === "https://api.github.com/copilot_internal/v2/token") {
      replyJson(response, { token: "copilot-token-fixture", refresh_in: 3600 })
    } else if (url.href === "https://api.github.com/user") {
      userRequested.resolve()
      await releaseUser.promise
      replyJson(response, { login: "fixture-user" })
    } else {
      replyJson(response, {}, 404)
    }
  })
  const redirect = redirectGitHubTo(github.origin)
  const restoreConnections = refuseExternalConnections()
  t.after(async () => {
    releaseUser.resolve()
    restoreConnections()
    redirect.restore()
    await github.close()
  })

  const config: ProxyConfig = {
    copilotBaseUrl: "http://127.0.0.1:1",
    copilotToken: undefined,
    host: "127.0.0.1",
    port: 0,
    upstreamTimeoutMs: 5000,
    vsCodeVersion: "1.99.3",
  }
  const session = await setupProxyAuth(config, { force: true, onDeviceCode: () => {} })

  assert.equal(config.copilotToken, "copilot-token-fixture")
  await userRequested.promise
  releaseUser.resolve()
  assert.equal(await session.githubLogin, "fixture-user")
})

// What `promise` rejects with. A promise that resolves fails the test.
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }

  throw new Error("Expected a rejection")
}

// Why: a proxy that answers CONNECT with a reply that does not parse leaves the raw reply in the
// error, and a reply that echoes Proxy-Authorization would carry the password, raw and in
// Basic form, into every log line that prints the error. Both proxy modes.
test("a malformed CONNECT reply that echoes the proxy password leaves none of it in the error", async (t) => {
  const proxy = await startEchoingProxy()
  const restoreConnections = refuseExternalConnections()
  t.after(async () => {
    configureUpstreamDispatcher(undefined)
    restoreConnections()
    await proxy.close()
  })
  const proxyUrl = proxy.url.replace("http://", "http://echo-user:echo-secret@")
  const basic = Buffer.from("echo-user:echo-secret").toString("base64")
  const modes: Array<{ label: string; upstreamProxy: string; variables: Record<string, string> }> = [
    { label: "URL", upstreamProxy: proxyUrl, variables: {} },
    { label: "env", upstreamProxy: "env", variables: { HTTPS_PROXY: proxyUrl } },
  ]

  for (const { label, upstreamProxy, variables } of modes) {
    const error = await withProxyEnvironment(variables, () => {
      configureUpstreamDispatcher(upstreamProxy)
      return rejectionOf(fetchUpstream("https://copilot.invalid/models", {}))
    })

    assert.ok(error instanceof TypeError, `${label}: ${String(error)}`)
    const cause = error.cause as NodeJS.ErrnoException
    assert.equal(cause.code, "HPE_INVALID_HEADER_TOKEN", label)
    assert.ok(!Object.hasOwn(cause, "rawPacket"), `${label}: the raw reply was kept`)
    const text = inspect(error, { depth: 8 })
    assert.ok(!text.includes("echo-secret"), `${label}: ${text}`)
    assert.ok(!text.includes(basic), `${label}: ${text}`)
  }

  assert.deepEqual(proxy.targets, ["copilot.invalid:443", "copilot.invalid:443"])
})

// Why: the error is cleaned in place, so callers still read its type, code and cause; usage
// names a failure by its cause's message or code. Credentials are replaced in its messages even
// when they are too short to register with the log redaction: only this error changes.
test("a transport error keeps its type, code and cause but loses every form of the proxy credentials", async (t) => {
  const failure = Object.assign(new Error("proxy said ab:cd, Basic YWI6Y2Q=, user ab, password cd"), {
    code: "ECONNRESET",
    rawPacket: Buffer.from("raw reply ab:cd"),
  })
  const redirect = redirectGitHubTo(`http://127.0.0.1:${await closedPort()}`, () => failure)
  t.after(() => {
    redirect.restore()
    configureUpstreamDispatcher(undefined)
  })
  configureUpstreamDispatcher(`http://ab:cd@127.0.0.1:${await closedPort()}`)

  const error = await rejectionOf(fetchUpstream("https://api.github.com/user", {}))

  assert.ok(error instanceof TypeError, String(error))
  assert.equal(error.message, "fetch failed")
  assert.equal(error.cause, failure)
  assert.equal(failure.code, "ECONNRESET")
  assert.ok(!Object.hasOwn(failure, "rawPacket"), "the raw reply was kept")
  assert.equal(failure.message, "proxy said [redacted], Basic [redacted], user [redacted], password [redacted]")
  assert.doesNotMatch(String(failure.stack).split("\n")[0], /ab|cd|YWI6Y2Q=/)
})

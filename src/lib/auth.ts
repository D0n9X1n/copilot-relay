// GitHub device auth plus file-backed Copilot token cache and refresh scheduling.
import { AsyncResource } from "node:async_hooks"
import fs from "node:fs/promises"
import { randomUUID } from "node:crypto"

import type { ProxyConfig } from "~/lib/config"
import { HTTPError } from "~/lib/error"
import { log, registerLogSecret } from "~/lib/log"
import { ensurePaths, homeRelative, paths } from "~/lib/paths"
import { terminalText } from "~/lib/terminal"
import { fetchUpstream, type UpstreamRequestInit } from "~/lib/upstream-dispatcher"

const copilotVersion = "0.26.7"
const editorPluginVersion = `copilot-chat/${copilotVersion}`
const userAgent = `GitHubCopilotChat/${copilotVersion}`
const githubApiVersion = "2022-11-28"

// GitHub calls use the upstream dispatcher too, so upstreamProxy covers sign-in and token refresh.
const githubApiBaseUrl = "https://api.github.com"
const githubBaseUrl = "https://github.com"
const githubClientId = "Iv1.b507a08c87ecfe98"
const githubAppScopes = ["read:user"].join(" ")

interface DeviceCodeResponse {
  device_code: string
  expires_in: number
  interval: number
  user_code: string
  verification_uri: string
}

interface AccessTokenResponse {
  access_token?: string
  error?: string
}

// Each GitHub auth call, body read included, gets this long; a stalled connection then fails
// instead of holding startup.
export const authCallTimeoutMs = 30_000

// How long to poll when GitHub's device code reports no usable expires_in.
export const defaultDeviceFlowSeconds = 900

// The time the device flow waits on, so a test can drive it. `deadline` returns a signal that
// aborts after `ms`; `sleep` rejects when its signal aborts.
export interface AuthClock {
  now: () => number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  deadline: (ms: number) => AbortSignal
}

export type AuthFetch = (url: string, init: UpstreamRequestInit) => Promise<Response>

const realClock: AuthClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }

    signal?.addEventListener("abort", onAbort, { once: true })
  }),
  deadline: (ms) => AbortSignal.timeout(ms),
}

const quickEditTipText = "Tip: a click in this window pauses output; press Esc or Enter to resume."

// In a Windows console with QuickEdit on, a click to copy the device code selects text and pauses the
// process's console writes until Esc or Enter, which looks like sign-in hanging. The tip is shown
// only on a Windows terminal, the stream that prints the code.
export const quickEditTip = (
  stream: { isTTY?: boolean },
  platform: NodeJS.Platform = process.platform,
): string | undefined => platform === "win32" && stream.isTTY === true ? quickEditTipText : undefined

// What `setup` and `models --deep` print to stderr for the device code, the tip first.
export const signInLines = (
  url: string,
  code: string,
  stream: { isTTY?: boolean } = process.stderr,
  platform: NodeJS.Platform = process.platform,
): Array<string> => {
  const tip = quickEditTip(stream, platform)
  const line = `Sign in: open ${terminalText(url)} and enter ${terminalText(code)}.`
  return tip === undefined ? [line] : [tip, line]
}

// One GitHub auth call and its JSON body, bounded by `bound` and by the caller's own signal.
const fetchAuthJson = async <T>(
  url: string,
  init: UpstreamRequestInit,
  bound: AbortSignal,
  fetch: AuthFetch,
  failure: string,
): Promise<T> => {
  const signal = init.signal ? AbortSignal.any([init.signal, bound]) : bound
  const response = await fetch(url, { ...init, signal })
  if (!response.ok) {
    throw new HTTPError(failure, response)
  }

  return (await response.json()) as T
}

interface CopilotTokenResponse {
  refresh_in: number
  token: string
}

interface StoredCopilotToken {
  refreshedAt: number
  refreshIn: number
  token: string
}

interface GitHubUserResponse {
  login: string
}

interface AuthOptions {
  allowDeviceLogin?: boolean
  force?: boolean
  onDeviceCode?: (url: string, code: string) => void
  // Cancels the background GitHub user lookup, so a stalled one cannot keep the process alive.
  loginSignal?: AbortSignal
}

export interface ProxyAuthSession {
  // Looked up in the background, so startup's upstream checks need not wait for GitHub. Resolves
  // to undefined when the lookup fails; it never rejects.
  githubLogin: Promise<string | undefined>
  source: "github-token"
}

// One caller waiting on the shared Copilot token exchange.
interface ExchangeWaiter {
  resolve: (refreshIn: number) => void
  reject: (error: unknown) => void
}

let copilotTokenRefreshTimer: ReturnType<typeof setTimeout> | undefined

// Bound when this module loads, outside any request. A timer created through it carries no
// request's async context, so the periodic refresh, which a rejected request's exchange can
// reschedule, never keeps that request's trace alive for the hours until it fires.
const inProcessContext = AsyncResource.bind(<T>(run: () => T): T => run())

const standardHeaders = () => ({
  accept: "application/json",
  "content-type": "application/json",
})

const readGitHubToken = async () => {
  await ensurePaths()
  const token = await fs.readFile(paths.githubTokenPath, "utf8")
  registerLogSecret(token.trim())
  return token.trim()
}

// The stored token, or undefined when there is none, for a command that must not write. Unlike
// readGitHubToken it creates no directory or file and migrates no legacy token.
export const readStoredGitHubToken = async (): Promise<string | undefined> => {
  let content: string

  try {
    content = await fs.readFile(paths.githubTokenPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined
    }

    throw error
  }

  const token = content.trim()
  registerLogSecret(token)

  return token === "" ? undefined : token
}

const writeGitHubToken = async (token: string) => {
  registerLogSecret(token.trim())
  await ensurePaths()
  await fs.writeFile(paths.githubTokenPath, `${token.trim()}\n`, {
    mode: 0o600,
  })
}

const readStoredCopilotToken = async (): Promise<StoredCopilotToken | undefined> => {
  await ensurePaths()
  try {
    const payload = JSON.parse(
      await fs.readFile(paths.copilotTokenPath, "utf8"),
    ) as Partial<StoredCopilotToken>
    if (
      typeof payload.token === "string"
      && typeof payload.refreshedAt === "number"
      && typeof payload.refreshIn === "number"
    ) {
      registerLogSecret(payload.token)
      return payload as StoredCopilotToken
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error
    }
  }

  // Migrate a legacy cache only if it still has the current JSON shape, so no stale shape reaches
  // the new cache. A missing file, or valid JSON of another shape, is skipped; a file that cannot
  // be read, is not valid JSON, or holds null throws instead.
  for (const legacyPath of paths.legacyCopilotTokenPaths) {
    try {
      const content = await fs.readFile(legacyPath, "utf8")
      const payload = JSON.parse(content) as Partial<StoredCopilotToken>
      if (
        typeof payload.token === "string"
        && typeof payload.refreshedAt === "number"
        && typeof payload.refreshIn === "number"
      ) {
        await fs.writeFile(paths.copilotTokenPath, content, { mode: 0o600 })
        await fs.chmod(paths.copilotTokenPath, 0o600)
        registerLogSecret(payload.token)
        return payload as StoredCopilotToken
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error
      }
    }
  }

  return undefined
}

const writeStoredCopilotToken = async (
  input: CopilotTokenResponse,
): Promise<void> => {
  registerLogSecret(input.token)
  await ensurePaths()

  const payload: StoredCopilotToken = {
    refreshedAt: Date.now(),
    refreshIn: input.refresh_in,
    token: input.token,
  }

  // Written to a fresh file and renamed into place, so a reader sees the old cache or the new one,
  // never a partial write.
  const temporaryPath = `${paths.copilotTokenPath}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    })
    await fs.rename(temporaryPath, paths.copilotTokenPath)
  } finally {
    await fs.rm(temporaryPath, { force: true })
  }
}

const getStoredTokenRemainingSeconds = (token: StoredCopilotToken): number => {
  const ageSeconds = Math.floor((Date.now() - token.refreshedAt) / 1000)
  return token.refreshIn - ageSeconds
}

const githubHeaders = (githubToken: string, vsCodeVersion: string) => ({
  ...standardHeaders(),
  authorization: `token ${githubToken}`,
  "editor-plugin-version": editorPluginVersion,
  "editor-version": `vscode/${vsCodeVersion}`,
  "user-agent": userAgent,
  "x-github-api-version": githubApiVersion,
  "x-vscode-user-agent-library-version": "electron-fetch",
})

export const getDeviceCode = (clock: AuthClock = realClock, fetch: AuthFetch = fetchUpstream): Promise<DeviceCodeResponse> =>
  fetchAuthJson<DeviceCodeResponse>(`${githubBaseUrl}/login/device/code`, {
    method: "POST",
    headers: standardHeaders(),
    body: JSON.stringify({
      client_id: githubClientId,
      scope: githubAppScopes,
    }),
  }, clock.deadline(authCallTimeoutMs), fetch, "Failed to get device code")

// When the device code expires, read once, as soon as the code arrives: time spent printing the
// prompt, which a paused console can stretch, counts against it.
export const deviceFlowEndsAt = (deviceCode: DeviceCodeResponse, clock: AuthClock = realClock): number => {
  const expiresIn = Number.isFinite(deviceCode.expires_in) && deviceCode.expires_in > 0 ?
      deviceCode.expires_in
    : defaultDeviceFlowSeconds
  return clock.now() + expiresIn * 1000
}

// One poll's answer. GitHub reports pending, slow_down, access_denied and expired_token in the body,
// whatever the status, so every body is decoded except a 5xx's, which is retried. Undefined means
// there is no answer to act on: a network failure, a 5xx, or a body that is not JSON or stalls.
const pollOnce = async (
  deviceCode: DeviceCodeResponse,
  bound: AbortSignal,
  fetch: AuthFetch,
): Promise<AccessTokenResponse | undefined> => {
  try {
    const response = await fetch(`${githubBaseUrl}/login/oauth/access_token`, {
      method: "POST",
      headers: standardHeaders(),
      body: JSON.stringify({
        client_id: githubClientId,
        device_code: deviceCode.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: bound,
    })
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }

    return (await response.json()) as AccessTokenResponse
  } catch {
    return undefined
  }
}

// Polls until the user authorizes in the browser or the device code expires at `endsAt`. Each poll
// and each wait is cut to the time left, so the flow never outlives the code. A pending answer waits
// the interval; slow_down adds five seconds to it for good; a denied or expired code stops at once;
// a network failure, a 5xx or an unreadable answer is retried at the current interval.
export const pollAccessToken = async (
  deviceCode: DeviceCodeResponse,
  clock: AuthClock = realClock,
  fetch: AuthFetch = fetchUpstream,
  endsAt: number = deviceFlowEndsAt(deviceCode, clock),
): Promise<string> => {
  let intervalMs = (Number.isFinite(deviceCode.interval) && deviceCode.interval > 0 ? deviceCode.interval : 5) * 1000
  const timeLeft = () => endsAt - clock.now()

  while (timeLeft() > 0) {
    const answer = await pollOnce(deviceCode, clock.deadline(Math.min(authCallTimeoutMs, timeLeft())), fetch)
    if (answer?.access_token) {
      return answer.access_token
    }

    if (answer?.error === "access_denied") {
      throw new Error("GitHub sign-in was denied in the browser. Run copilot-relay auth to try again.")
    }

    if (answer?.error === "expired_token") {
      throw new Error("The GitHub device code expired before sign-in finished. Run copilot-relay auth to get a new one.")
    }

    if (answer?.error === "slow_down") {
      intervalMs += 5000
    }

    const wait = Math.min(intervalMs, timeLeft())
    if (wait <= 0) {
      break
    }

    await clock.sleep(wait)
  }

  throw new Error("GitHub sign-in did not finish before the device code expired. Run copilot-relay auth to try again.")
}

// The device flow: request a code, fix its expiry, show it with `announce`, then poll until it is
// used or expires.
export const signInWithDeviceCode = async (
  announce: (deviceCode: DeviceCodeResponse) => void,
  clock: AuthClock = realClock,
  fetch: AuthFetch = fetchUpstream,
): Promise<string> => {
  const deviceCode = await getDeviceCode(clock, fetch)
  const endsAt = deviceFlowEndsAt(deviceCode, clock)
  announce(deviceCode)
  return pollAccessToken(deviceCode, clock, fetch, endsAt)
}

export const getGitHubUser = (
  githubToken: string,
  vsCodeVersion: string,
  signal?: AbortSignal,
  clock: AuthClock = realClock,
  fetch: AuthFetch = fetchUpstream,
): Promise<GitHubUserResponse> =>
  fetchAuthJson<GitHubUserResponse>(`${githubApiBaseUrl}/user`, {
    headers: githubHeaders(githubToken, vsCodeVersion),
    ...(signal && { signal }),
  }, clock.deadline(authCallTimeoutMs), fetch, "Failed to get GitHub user")

const getCopilotToken = async (
  githubToken: string,
  vsCodeVersion: string,
  signal?: AbortSignal,
): Promise<CopilotTokenResponse> => {
  const response = await fetchUpstream(
    `${githubApiBaseUrl}/copilot_internal/v2/token`,
    {
      headers: githubHeaders(githubToken, vsCodeVersion),
      signal,
    },
  )

  if (!response.ok) {
    throw new HTTPError("Failed to get Copilot token", response)
  }

  return (await response.json()) as CopilotTokenResponse
}

// The plan and quota behind `copilot-relay usage`. It is read with the GitHub token itself, so no
// Copilot token is exchanged for it. Like every GitHub call it goes through the upstream
// dispatcher, so upstreamProxy applies. The body is GitHub's internal format; the caller checks it.
export const getCopilotUsage = async (
  githubToken: string,
  vsCodeVersion: string,
  signal?: AbortSignal,
): Promise<unknown> => {
  const response = await fetchUpstream(`${githubApiBaseUrl}/copilot_internal/user`, {
    headers: githubHeaders(githubToken, vsCodeVersion),
    signal,
  })

  if (!response.ok) {
    throw new HTTPError("Failed to get Copilot usage", response)
  }

  return response.json()
}

const isCopilotTokenError = (error: unknown): boolean =>
  error instanceof HTTPError && error.message === "Failed to get Copilot token"

const ensureGitHubToken = async (options: AuthOptions = {}) => {
  const existingToken = options.force ? "" : await readGitHubToken()
  if (existingToken) {
    log.info(`Using cached GitHub token at ${homeRelative(paths.githubTokenPath)}`)
    return existingToken
  }

  if (options.allowDeviceLogin === false) {
    throw new Error("GitHub sign-in is required. Run copilot-relay auth interactively.")
  }

  const githubToken = await signInWithDeviceCode((deviceCode) => {
    if (options.onDeviceCode) {
      options.onDeviceCode(deviceCode.verification_uri, deviceCode.user_code)
      return
    }

    // The logger prints this prompt on the stream it writes info to: stdout, unless a command such
    // as models has sent it to stderr. That stream decides whether the tip is shown.
    const tip = quickEditTip(log.options.stdout ?? process.stdout)
    if (tip !== undefined) {
      log.info(tip)
    }

    log.info(
      `Open ${deviceCode.verification_uri} and enter code ${deviceCode.user_code}`,
    )
  })
  await writeGitHubToken(githubToken)
  log.info(`GitHub token synced to ${homeRelative(paths.githubTokenPath)}`)

  return githubToken
}

const loadGitHubLogin = async (
  githubToken: string,
  vsCodeVersion: string,
  signal?: AbortSignal,
): Promise<string | undefined> => {
  try {
    const user = await getGitHubUser(githubToken, vsCodeVersion, signal)
    return user.login
  } catch (error) {
    // Cancelled on shutdown; nothing is waiting for the login any more.
    if (!signal?.aborted) {
      log.error("Could not load GitHub user:", error)
    }

    return undefined
  }
}

export const setupProxyAuth = async (
  config: ProxyConfig,
  options: AuthOptions = {},
): Promise<ProxyAuthSession> => {
  let githubToken = await ensureGitHubToken(options)

  const exchangeCopilotToken = async () => {
    // upstreamTimeoutSeconds: 0 disables the request deadline, but the token exchange is never left
    // unbounded: it falls back to 180 seconds, the shipped default.
    const tokenResponse = await getCopilotToken(
      githubToken,
      config.vsCodeVersion,
      AbortSignal.timeout(config.upstreamTimeoutMs > 0 ? config.upstreamTimeoutMs : 180_000),
    )

    if (
      typeof tokenResponse.token !== "string"
      || !tokenResponse.token.trim()
      || !Number.isFinite(tokenResponse.refresh_in)
      || tokenResponse.refresh_in <= 0
    ) {
      throw new Error("Copilot token exchange returned invalid credentials metadata.")
    }

    await writeStoredCopilotToken(tokenResponse)
    config.copilotToken = tokenResponse.token
    config.copilotTokenGeneration = (config.copilotTokenGeneration ?? 0) + 1
    scheduleCopilotTokenRefresh(tokenResponse.refresh_in)
    return tokenResponse.refresh_in
  }

  // Concurrent callers (the refresh timer and requests whose token was rejected) share one exchange.
  // It starts outside any request's async context and holds only the waiters still waiting, so a
  // request that times out or is cancelled while the exchange is pending leaves nothing behind it:
  // the exchange keeps its own bound and its other waiters.
  let exchangeWaiters: Set<ExchangeWaiter> | undefined
  const applyCopilotToken = (signal?: AbortSignal): Promise<number> => {
    if (signal?.aborted) {
      return Promise.reject(signal.reason)
    }

    if (!exchangeWaiters) {
      const waiters = new Set<ExchangeWaiter>()
      exchangeWaiters = waiters
      // The in-flight slot is cleared before any waiter resumes, so a waiter that asks again starts
      // a new exchange instead of joining the one that just ended.
      inProcessContext(() => exchangeCopilotToken().then((refreshIn) => {
        exchangeWaiters = undefined
        for (const waiter of waiters) {
          waiter.resolve(refreshIn)
        }
      }, (error: unknown) => {
        exchangeWaiters = undefined
        for (const waiter of waiters) {
          waiter.reject(error)
        }
      }))
    }

    const waiters = exchangeWaiters
    return new Promise<number>((resolve, reject) => {
      const detach = () => {
        waiters.delete(waiter)
        signal?.removeEventListener("abort", abort)
      }

      const abort = () => {
        detach()
        reject(signal?.reason)
      }

      const waiter: ExchangeWaiter = {
        resolve: (refreshIn) => {
          detach()
          resolve(refreshIn)
        },
        reject: (error) => {
          detach()
          reject(error)
        },
      }

      waiters.add(waiter)
      signal?.addEventListener("abort", abort, { once: true })
    })
  }

  const scheduleCopilotTokenRefresh = (refreshIn: number) => {
    if (copilotTokenRefreshTimer) {
      clearTimeout(copilotTokenRefreshTimer)
    }

    // Refresh one minute before GitHub's `refresh_in` deadline, but keep a
    // one-minute floor so failure retries do not spin in a tight loop.
    const refreshMs = Math.max(refreshIn - 60, 60) * 1000
    log.info(
      `Next Copilot token refresh in ${Math.round(refreshMs / 1000)}s`,
    )

    copilotTokenRefreshTimer = inProcessContext(() => setTimeout(async () => {
      try {
        await applyCopilotToken()
        log.info("Refreshed Copilot token")
      } catch {
        log.error("Failed to refresh Copilot token; retrying in 60s")
        // Keep the last token active and retry soon; in-flight requests can
        // continue until the bearer token actually expires.
        scheduleCopilotTokenRefresh(60)
      }
    }, refreshMs))

    // Unref'd, so a pending refresh alone does not keep the process running.
    if (typeof copilotTokenRefreshTimer.unref === "function") {
      copilotTokenRefreshTimer.unref()
    }
  }

  const storedToken = await readStoredCopilotToken()
  let refreshIn: number

  // Avoid using tokens that are close to expiry; Claude Code requests can
  // be long-running, so keep at least one minute of freshness for new calls.
  if (storedToken && getStoredTokenRemainingSeconds(storedToken) > 60) {
    config.copilotToken = storedToken.token
    refreshIn = getStoredTokenRemainingSeconds(storedToken)
    log.info(`Using cached Copilot token at ${homeRelative(paths.copilotTokenPath)}`)
    scheduleCopilotTokenRefresh(refreshIn)
  } else {
    try {
      refreshIn = await applyCopilotToken()
    } catch (error) {
      if (options.allowDeviceLogin === false || options.force || !isCopilotTokenError(error)) {
        throw error
      }

      // A cached GitHub token can still become unable to mint Copilot tokens
      // after revocation or account changes; only this specific failure gets
      // a fresh device-auth attempt.
      log.error(
        "Cached GitHub auth could not get a Copilot token; running device auth again.",
      )
      githubToken = await ensureGitHubToken({
        ...options,
        force: true,
      })
      refreshIn = await applyCopilotToken()
    }
  }

  // The client passes the token and generation its rejected request carried. If either has moved
  // on, a newer token is already in place and there is nothing to refresh.
  // A caller whose signal aborts stops waiting at once, with the signal's reason; the exchange goes on.
  config.refreshCopilotToken = async (rejectedToken, generation, signal) => {
    if (config.copilotToken !== rejectedToken || (config.copilotTokenGeneration ?? 0) !== generation) {
      return
    }

    try {
      await applyCopilotToken(signal)
    } catch {
      if (signal?.aborted) {
        throw signal.reason
      }

      throw new Error("Copilot token refresh failed; upstream request was not replayed.")
    }
  }

  return {
    githubLogin: loadGitHubLogin(githubToken, config.vsCodeVersion, options.loginSignal),
    source: "github-token",
  }
}

export const runProxyAuth = async (
  config: ProxyConfig,
  options: AuthOptions = {},
) => {
  const githubToken = await ensureGitHubToken({
    ...options,
    force: true,
  })

  const user = await getGitHubUser(githubToken, config.vsCodeVersion)
  log.info(`GitHub token written to ${homeRelative(paths.githubTokenPath)}`)
  log.info(`Logged in as ${user.login}`)
}
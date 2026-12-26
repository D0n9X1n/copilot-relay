// Requests to a relay's own listener, to learn whether one runs there and how it is doing. Kept apart
// from the status command, because start and launch ask too and need none of its report.
import { HttpClient, type HttpRequestInit } from "~/lib/http-client"

export const localProbeTimeoutMs = 5_000

export interface ProbeResult {
  detail?: string
  ms?: number
  ok: boolean
}

const relayClient = new HttpClient()

/**
 * How the probes reach the relay's own listener: directly, never through the upstream client, since
 * upstreamProxy is for Copilot and GitHub. Node's fetch would not do: with NODE_USE_ENV_PROXY=1 it
 * sends even a request to localhost through HTTP_PROXY unless NO_PROXY exempts it, so through a proxy
 * that refuses, status would report a healthy relay as unusable.
 *
 * An object, so a test can replace fetch.
 */
export const relayListener = {
  fetch: (url: string, init: HttpRequestInit) => relayClient.fetch(url, init),
}

/** One request to the relay, with its body read as JSON. */
export const probe = async (
  url: string,
  init: HttpRequestInit,
  timeoutMs: number,
): Promise<{ body: unknown; ms: number; ok: boolean; status: number }> => {
  const started = performance.now()
  const response = await relayListener.fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = (await response.json().catch(() => undefined)) as unknown

  return {
    body,
    ms: Math.round(performance.now() - started),
    ok: response.ok,
    status: response.status,
  }
}

export const describeError = (error: unknown): string => {
  if (error instanceof Error) {
    // AbortSignal.timeout() rejects fetch with a DOMException named TimeoutError.
    return error.name === "TimeoutError" ? "timed out" : error.message
  }

  return String(error)
}

/**
 * Probes /healthz, which also reports the daemon's own version.
 *
 * The version rides along on a probe `status` already makes, so asking what is
 * running costs nothing extra. Absent for a daemon older than v0.3.1, which is
 * itself informative, so it stays optional rather than defaulting to the
 * caller's version.
 */
export const checkHealth = async (
  baseUrl: string,
): Promise<{ result: ProbeResult; version?: string }> => {
  try {
    const probeResult = await probe(`${baseUrl}/healthz`, {}, localProbeTimeoutMs)
    const version = (probeResult.body as { version?: unknown } | undefined)
      ?.version

    return {
      result:
        probeResult.ok ?
          { ms: probeResult.ms, ok: true }
        : { detail: `http ${probeResult.status}`, ms: probeResult.ms, ok: false },
      ...(typeof version === "string" && version ? { version } : {}),
    }
  } catch (error) {
    return { result: { detail: describeError(error), ok: false } }
  }
}

// Asks npm whether a newer copilot-relay exists. Only `status` calls this; the relay never does.
import fs from "node:fs/promises"
import path from "node:path"

import type { AppConfig } from "~/lib/app-config"
import { readFileSnapshot, writeFileSnapshot } from "~/lib/atomic-file"
import { paths } from "~/lib/paths"
import { loadUndici } from "~/lib/undici"
import { buildUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { appVersion } from "~/lib/version"

const timeLimitMs = 2_000
const hourMs = 60 * 60 * 1000
const dayMs = 24 * hourMs
const statePath = path.join(paths.appDir, "update-check.json")

// Everything npm or the saved file says is untrusted, so only this short form of a SemVer version is
// ever read from it. It holds no character a terminal acts on.
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9A-Za-z-]{1,20}(?:\.[0-9A-Za-z-]{1,20}){0,4}))?$/

let gaveUp = false

/** How the check reaches npm. An object, so a test can replace it. */
export const npmRegistry = {
  /** True when a request was cut off at the time limit. */
  gaveUp: (): boolean => gaveUp,
  fetchLatest: async (upstreamProxy: string | undefined): Promise<unknown> => {
    // Its own dispatcher rather than fetchUpstream's, which logs a hint when a request fails.
    const dispatcher = buildUpstreamDispatcher(upstreamProxy)
    const signal = AbortSignal.timeout(timeLimitMs)
    try {
      const response = await loadUndici().fetch("https://registry.npmjs.org/copilot-relay/latest", {
        dispatcher,
        // No version, account or machine data; without this, undici names itself.
        headers: { "user-agent": "node" },
        redirect: "error",
        signal,
      })
      return response.ok ? await response.json() : undefined
    } finally {
      gaveUp ||= signal.aborted
      void dispatcher.destroy()
    }
  },
}

const asVersion = (value: unknown): string | undefined =>
  typeof value === "string" && versionPattern.test(value) ? value : undefined

// SemVer order of two dot-separated parts: numbers by value and below words, and a missing part first.
const compareParts = (left: string | undefined, right: string | undefined): number => {
  if (left === right) {
    return 0
  }

  if (left === undefined || right === undefined) {
    return left === undefined ? -1 : 1
  }

  const [leftNumber, rightNumber] = [left, right].map((part) => /^\d+$/.test(part) ? Number(part) : Infinity)
  if (leftNumber !== rightNumber) {
    return leftNumber - rightNumber
  }

  return left < right ? -1 : 1
}

// A release sorts after its prereleases, so "1" or "0" stands for that before the prerelease's parts.
const orderedParts = (version: string): Array<string> => {
  const [, major, minor, patch, prerelease] = versionPattern.exec(version)!
  return [major, minor, patch, ...(prerelease === undefined ? ["1"] : ["0", ...prerelease.split(".")])]
}

const isNewer = (latest: string, installed: string): boolean => {
  // A prerelease is offered only to someone who already runs one.
  if (latest.includes("-") && !installed.includes("-")) {
    return false
  }

  const [left, right] = [orderedParts(latest), orderedParts(installed)]
  const orders = Array.from({ length: Math.max(left.length, right.length) }, (_, index) => compareParts(left[index], right[index]))
  return (orders.find((order) => order !== 0) ?? 0) > 0
}

interface UpdateState {
  nextCheckAt?: number
  latest?: string
}

const readState = async (): Promise<UpdateState> => {
  const { raw } = await readFileSnapshot(statePath)
  try {
    const saved = JSON.parse(raw ?? "{}")
    return { nextCheckAt: Number(saved.nextCheckAt) || 0, latest: asVersion(saved.latest) }
  } catch {
    return {}
  }
}

const saveState = async (state: UpdateState): Promise<void> =>
  writeFileSnapshot(await readFileSnapshot(statePath), JSON.stringify(state) + "\n", { ownerOnly: true })

const readLatest = async (upstreamProxy: string | undefined, now: number): Promise<string | undefined> => {
  const { nextCheckAt = 0, latest } = await readState()
  // A time more than a day away was saved before the clock moved back.
  if (nextCheckAt > now && nextCheckAt <= now + dayMs) {
    return latest
  }

  // Only an existing directory is written to, so `status` before the first start creates nothing.
  await fs.access(paths.appDir)
  // Saved before the request: a check that fails or is interrupted waits an hour, and one whose time
  // cannot be saved is not made at all.
  await saveState({ nextCheckAt: now + hourMs, latest })
  const answer = await npmRegistry.fetchLatest(upstreamProxy).catch(() => undefined)
  const answered = asVersion((answer as { version?: unknown } | null | undefined)?.version)
  if (answered === undefined) {
    return latest
  }

  await saveState({ nextCheckAt: now + dayMs, latest: answered }).catch(() => undefined)
  return answered
}

/**
 * The version npm offers when it is newer than the installed one. Never rejects: a check that cannot
 * be made says nothing.
 */
export const findNewerVersion = async (
  { updateCheck, upstreamProxy }: Pick<AppConfig, "updateCheck" | "upstreamProxy">,
  installed = appVersion,
  now = Date.now(),
): Promise<string | undefined> => {
  if (!updateCheck || !versionPattern.test(installed)) {
    return undefined
  }

  const latest = await readLatest(upstreamProxy, now).catch(() => undefined)
  return latest !== undefined && isNewer(latest, installed) ? latest : undefined
}

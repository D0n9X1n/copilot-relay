// Asks npm whether a newer copilot-relay exists. Only `status` calls this; the relay never does.
import fs from "node:fs/promises"
import path from "node:path"

import type { AppConfig } from "~/lib/app-config"
import { readFileSnapshot, writeFileSnapshot, type FileSnapshot } from "~/lib/atomic-file"
import { paths } from "~/lib/paths"
import { loadUndici } from "~/lib/undici"
import { buildUpstreamDispatcher } from "~/lib/upstream-dispatcher"
import { appVersion } from "~/lib/version"

const timeLimitMs = 2_000
const dayMs = 24 * 60 * 60 * 1000
const cachePath = path.join(paths.appDir, "update-check.json")

// Everything npm or the saved file says is untrusted, so only this short form of a SemVer version is
// ever read from it. It holds no character a terminal acts on.
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9A-Za-z-]{1,20}(?:\.[0-9A-Za-z-]{1,20}){0,4}))?$/

let gaveUp = false

/** How the check reaches npm. An object, so a test can replace it. */
export const npmRegistry = {
  /** True when a check was cut off at the time limit. */
  gaveUp: (): boolean => gaveUp,
  fetchLatest: async (upstreamProxy: string | undefined, signal: AbortSignal): Promise<unknown> => {
    // Its own dispatcher rather than fetchUpstream's, which logs a hint when a request fails.
    const dispatcher = buildUpstreamDispatcher(upstreamProxy)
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

// A link in place of the file would have its target overwritten, such as config.yaml, so only the
// file itself is used. realpath fails before the first start, when there is no directory to save in.
const openCache = async (): Promise<FileSnapshot> => {
  const snapshot = await readFileSnapshot(cachePath)
  if (snapshot.resolvedPath !== path.join(await fs.realpath(paths.appDir), path.basename(cachePath))) {
    throw new Error("The update check's cache is a link")
  }

  return snapshot
}

const readCache = async (): Promise<{ checkedAt: number; latest?: string }> => {
  const { raw } = await openCache()
  try {
    const saved = JSON.parse(raw ?? "{}")
    return { checkedAt: Number(saved.checkedAt) || 0, latest: asVersion(saved.latest) }
  } catch {
    return { checkedAt: 0 }
  }
}

const saveCache = async (checkedAt: number, latest: string | undefined): Promise<void> =>
  writeFileSnapshot(await openCache(), JSON.stringify({ checkedAt, latest }) + "\n", { ownerOnly: true })

const readLatest = async (upstreamProxy: string | undefined, now: number, signal: AbortSignal): Promise<string | undefined> => {
  const { checkedAt, latest } = await readCache()
  // A time in the future was saved before the clock moved back.
  if (checkedAt <= now && now - checkedAt < dayMs) {
    return latest
  }

  // Saved before the request, so a failed attempt also waits a day, and one that cannot be saved is
  // not made.
  await saveCache(now, latest)
  const answer = await npmRegistry.fetchLatest(upstreamProxy, signal).catch(() => undefined)
  const answered = asVersion((answer as { version?: unknown } | null | undefined)?.version)
  if (answered === undefined) {
    return latest
  }

  await saveCache(now, answered)
  return answered
}

/**
 * The version npm offers when it is newer than the installed one. Never rejects and never takes
 * longer than the time limit: a check that cannot be made says nothing.
 */
export const findNewerVersion = async (
  { updateCheck, upstreamProxy }: Pick<AppConfig, "updateCheck" | "upstreamProxy">,
  installed = appVersion,
  now = Date.now(),
): Promise<string | undefined> => {
  if (!updateCheck || !versionPattern.test(installed)) {
    return undefined
  }

  const signal = AbortSignal.timeout(timeLimitMs)
  const latest = await Promise.race([
    readLatest(upstreamProxy, now, signal).catch(() => undefined),
    new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
  ])
  gaveUp ||= signal.aborted
  return latest !== undefined && isNewer(latest, installed) ? latest : undefined
}

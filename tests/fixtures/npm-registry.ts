// Keeps a suite that runs `status` away from npm.
import assert from "node:assert/strict"
import test from "node:test"

/**
 * Replaces the request of the update check. The check hides every failure, so an unstubbed one is
 * counted and fails the test it ran in. Such a test must stub it or set `updateCheck: false`.
 */
export const refuseNpmRegistry = (registry: { fetchLatest: (upstreamProxy: string | undefined, signal: AbortSignal) => Promise<unknown> }): void => {
  let unstubbed = 0
  registry.fetchLatest = async () => {
    unstubbed++
    throw new Error("An unstubbed update check")
  }

  test.afterEach(() => {
    const count = unstubbed
    unstubbed = 0
    assert.equal(count, 0, "This test asked npm for the latest version")
  })
}

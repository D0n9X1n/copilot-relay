import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"

import { getLogPath, paths } from "../../src/lib/paths"
import { readRecentRequests } from "../../src/lib/recent-requests"

// Half past midnight, local time: the last hour is in yesterday's file and today's.
const now = new Date(2026, 11, 24, 0, 30)
const today = getLogPath(now)
const yesterday = getLogPath(new Date(2026, 11, 23, 12))

const minutesAgo = (minutes: number): string => new Date(now.getTime() - minutes * 60_000).toISOString()
const summary = (minutes: number, id: string, status = 200): string =>
  `${minutesAgo(minutes)} info request_id=${id} POST /v1/messages -> ${status} 9ms\n`

test.beforeEach(async () => {
  await fs.rm(paths.logsDir, { recursive: true, force: true })
  await fs.mkdir(paths.logsDir, { recursive: true })
})

test("an hour that crosses local midnight is counted from both days' logs, and nothing older", async () => {
  await fs.writeFile(yesterday, summary(61, "old", 502) + summary(59, "a", 502) + summary(31, "b"))
  await fs.writeFile(today, summary(10, "c") + summary(1, "d", 429))

  const recent = await readRecentRequests(now)
  assert.equal(recent?.requests, 4)
  assert.equal(recent?.failed, 2)

  // Right after midnight the relay may not have logged anything yet.
  await fs.rm(today)
  assert.equal((await readRecentRequests(now))?.requests, 2)
})

test("a log that is missing or cannot be read gives no count rather than an hour without requests", async () => {
  assert.equal(await readRecentRequests(now), null)

  await fs.mkdir(today)
  await fs.writeFile(yesterday, summary(40, "a"))
  assert.equal(await readRecentRequests(now), null)

  await fs.rmdir(today)
  await fs.writeFile(today, "")
  await fs.rm(yesterday)
  assert.deepEqual(await readRecentRequests(now), {
    requests: 0, failed: 0, causes: { network: 0, upstream5xx: 0, rateLimit: 0, refused: 0, other: 0 },
  })
})

test("an entry that starts in one block of the file and ends in the next is counted once and whole", async () => {
  // Entries of a few sizes fill many blocks, so block boundaries cut entries at different places.
  const entries = Array.from({ length: 20_000 }, (_, index) =>
    summary(20, `r${index}`, 500).replace("\n", ` error="${"é".repeat(index % 7)}"\n`))
  await fs.writeFile(today, `not an entry\n${entries.join("")}`)

  const recent = await readRecentRequests(now)
  assert.equal(recent?.requests, 20_000)
  assert.equal(recent?.causes.other, 20_000)
})

test("text a client controls cannot add a request or a cause", async () => {
  await fs.writeFile(today, [
    `${minutesAgo(5)} error request_id=a payload "request_id=b POST /v1/messages -> 500 1ms"\n`,
    `${minutesAgo(5)} info request_id=a POST /v1/messages/x -> 500 1ms\n`,
    `${minutesAgo(5)} info request_id=c GET /v1/messages -> 500 1ms\n`,
  ].join(""))

  assert.equal((await readRecentRequests(now))?.requests, 0)
})

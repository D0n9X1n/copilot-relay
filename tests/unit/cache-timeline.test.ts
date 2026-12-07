import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { stripVTControlCharacters } from "node:util"

import { testHomeEnv } from "../fixtures/test-home.mjs"

// paths.ts resolves the home directory when it is imported, so it is redirected first. Node reads
// USERPROFILE on Windows and HOME elsewhere, so testHomeEnv sets both.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-cache-timeline-unit-"))
Object.assign(process.env, testHomeEnv(home))
process.env.CONSOLA_LEVEL = "0"

// India Standard Time is UTC+05:30 all year, with no daylight saving. Its local hours start half
// way through UTC hours, so a timeline that bucketed by UTC would fail the local-hour checks.
process.env.TZ = "Asia/Kolkata"

const {
  buildCacheReport,
  buildCacheTimeline,
  CacheUsageError,
  renderCacheReport,
  resolveCacheOptions,
} = await import("../../src/lib/cache-report")
const { flushLogs } = await import("../../src/lib/log")
const { paths } = await import("../../src/lib/paths")
const { displayWidth } = await import("../../src/lib/terminal")
type CacheArguments = import("../../src/lib/cache-report").CacheArguments
type CacheReportOptions = import("../../src/lib/cache-report").CacheReportOptions
type CacheRow = import("../../src/lib/cache-report").CacheRow

assert.ok(paths.logsDir.startsWith(home), paths.logsDir)

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

// 17:30 local time on 2026-10-03, after every fixture entry, and the instant 24 hours earlier.
const now = new Date("2026-10-03T12:00:00.000Z")
const lastDay = new Date("2026-10-02T12:00:00.000Z")

const dated = (day: string): string => `copilot-relay.${day}.log`

const completion = (timestamp: string, fields: string): string =>
  `${timestamp} info request_id=req upstream_request_id=up completion ${fields}`

const entries = (...lines: Array<string>): string => lines.map((line) => `${line}\n`).join("")

const writeLogs = async (files: Record<string, string>): Promise<void> => {
  await fs.rm(paths.logsDir, { recursive: true, force: true })
  await fs.mkdir(paths.logsDir, { recursive: true })

  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(paths.logsDir, name), content)
  }
}

const inTimeZone = async (zone: string, run: () => Promise<void>): Promise<void> => {
  process.env.TZ = zone

  try {
    await run()
  } finally {
    process.env.TZ = "Asia/Kolkata"
  }
}

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1

const assertInOrder = (text: string, needles: Array<string>): void => {
  let cursor = -1

  for (const needle of needles) {
    const found = text.indexOf(needle, cursor + 1)
    assert.ok(found > cursor, `Expected ${JSON.stringify(needle)} after offset ${cursor} in:\n${text}`)
    cursor = found
  }
}

const renderTimeline = (
  rows: Array<CacheRow>,
  options: CacheReportOptions,
  color = false,
  unicode = true,
  width = 80,
): Array<string> => renderCacheReport(rows, options, color, unicode, width)

const resolveArgs = (args: CacheArguments): CacheReportOptions => resolveCacheOptions(args, now)

const aggregateTimeline = (rows: ReadonlyArray<CacheRow>, goal: number) => buildCacheTimeline(rows, goal)

// Extracts the bar interior between left and right rail markers for a measured row.
const barInterior = (line: string, unicode: boolean): string => {
  const rail = unicode ? "│" : "|"
  const start = line.indexOf(rail)
  const end = line.lastIndexOf(rail)

  assert.ok(start !== -1 && end > start, `Expected bar rails on line: ${line}`)
  return line.slice(start + 1, end)
}

const eighthScore = (bar: string): number => {
  const weights: Record<string, number> = {
    " ": 0,
    "▏": 1,
    "▎": 2,
    "▍": 3,
    "▌": 4,
    "▋": 5,
    "▊": 6,
    "▉": 7,
    "█": 8,
  }
  let total = 0

  for (const ch of bar) {
    assert.ok(ch in weights, `Unexpected bar character ${JSON.stringify(ch)} in ${JSON.stringify(bar)}`)
    total += weights[ch]
  }

  return total
}

const testBucket = "2026-10-03 12:00"
const hourlyTimeline: CacheReportOptions = { view: "hourly", goal: 95, timeline: true }

const timelineFixture = (model: string, total: number, read: number | null, bucket = testBucket): CacheRow => ({
  bucket,
  model,
  route: "/responses",
  requests: 1,
  unknownCacheRequests: Number(read === null),
  zeroCacheReadRequests: Number(read === 0),
  totalInputTokens: total,
  cacheReadTokens: read ?? 0,
  uncachedInputTokens: total - (read ?? 0),
  cacheWriteTokens: null,
  hitRate: read !== null && total > 0 ? read / total : null,
  belowGoal: read !== null && total > 0 && read / total < 0.95,
  warmRequests: 0,
  warmInputTokens: 0,
  warmCacheReadTokens: 0,
  warmHitRate: null,
})

test("an unknown model's absent token count takes no extra columns when styled", () => {
  const unknown = timelineFixture("short", 0, null, "2026-10-03 13:00")
  for (const rows of [[unknown, timelineFixture("long-model-name", 1000, 960)], [unknown]]) {
    for (const width of [20, 60, 80]) {
      const plain = renderTimeline(rows, hourlyTimeline, false, true, width)
      const styled = renderTimeline(rows, hourlyTimeline, true, true, width).map(stripVTControlCharacters)
      const label = plain.find((line) => line.includes("● short"))
      assert.ok(label)
      assert.equal(styled.find((line) => line.includes("● short")), label)
      assert.ok(styled.every((line) => displayWidth(line) <= width && line === line.trimEnd()))
    }
  }
})

test("the timeline distinguishes the goal, its five-point margin, known zero input and unreported caching", () => {
  const rows = [
    timelineFixture("a", 10_000, 9500),
    timelineFixture("b", 10_000, 9499),
    timelineFixture("c", 10_000, 9000),
    timelineFixture("d", 10_000, 8999),
    timelineFixture("e", 0, 0),
    timelineFixture("f", 0, null),
    timelineFixture("g", 1000, 1000),
  ]
  const palettes = [
    { depth: 4, good: "32", near: "33", bad: "31", identity: /^[39][456]$/ },
    { depth: 8, good: "38;5;34", near: "38;5;172", bad: "38;5;160", identity: /^38;5;\d+$/ },
    { depth: 24, good: "38;2;22;163;74", near: "38;2;217;119;6", bad: "38;2;220;38;38", identity: /^38;2;\d+;\d+;\d+$/ },
  ] as const
  const sgr = (code: string, text: string): string => `\u001b[${code}m${text}\u001b[0m`

  for (const { depth, good, near, bad, identity } of palettes) {
    const lines = renderCacheReport(rows, hourlyTimeline, true, false, 80, depth)
    const modelLines = lines.filter((line) => /\* [a-g]\b/.test(stripVTControlCharacters(line)))
    assert.equal(modelLines.length, rows.length)
    const identities = modelLines.map((line) => /\u001b\[([\d;]+)m\* [a-g]\u001b\[0m/.exec(line)?.[1] ?? "")
    assert.ok(identities.every((code) => identity.test(code)))
    assert.equal(new Set(identities.slice(0, 6)).size, 6)
    assert.equal(identities[6], identities[0])

    const measured = [
      [0, "95.00%", good, "ok", good],
      [1, "94.99%", near, "below", bad],
      [2, "90.00%", near, "below", bad],
      [3, "89.99%", bad, "below", bad],
    ] as const
    for (const [index, value, fill, goal, goalInk] of measured) {
      assert.ok(modelLines[index].includes(`\u001b[${fill}m#`), value)
      assert.ok(modelLines[index].includes(sgr(fill, value)), value)
      assert.ok(modelLines[index].endsWith(sgr(goalInk, goal)), goal)
    }

    assert.ok(modelLines[4].includes(sgr("90", "0")))
    assert.ok(modelLines[4].includes(sgr("90", "n/a")))
    assert.ok(modelLines[5].includes(sgr("90", "unknown")))
    assert.match(stripVTControlCharacters(modelLines[5]), /\* f +\.+ +unknown +-$/)
    assert.ok(modelLines[6].includes(sgr("90", "1K")))
    const plain = lines.map(stripVTControlCharacters).join("\n")
    assert.match(plain, /^[\x20-\x7e\n]+$/)
    assert.match(plain, /unknown = no cache_read_input_tokens logged/)
    assert.match(plain, /n\/a = known caching with 0 input\s+tokens/)
    assert.equal(lines.at(-1), [sgr(good, "# at or above 95%"), sgr(near, "# within 5 points"), sgr(bad, "# further below")].join("  "))
  }
})

test("a below-goal model fits even when its hour meets the goal", () => {
  const rows = [timelineFixture("claude-opus-5.5", 10_000, 9900), timelineFixture("gpt-5.5", 100, 50)]
  for (const width of [40, 60, 80]) {
    const lines = renderTimeline(rows, hourlyTimeline, false, true, width)
    assertInOrder(lines.join("\n"), [testBucket, "98.51%", "claude-opus-5.5", "99.00%", "gpt-5.5", "50.00%"])
    for (const line of lines) {
      assert.ok(displayWidth(line) <= width, `${displayWidth(line)} > ${width}: ${line}`)
    }
  }
})

test("the ASCII timeline prints a long model name in full with only ASCII characters", () => {
  const rows = [timelineFixture("gpt-5.5-2026-04-23", 100, 99)]
  const lines = renderTimeline(rows, hourlyTimeline, false, false, 80)
  assert.match(lines.join("\n"), /\* gpt-5\.5-2026-04-23 /)
  assert.match(lines.join("\n"), /^[\x20-\x7e\n]+$/)
})

test("models that share a long prefix keep distinct full names at every width without color", () => {
  const models = ["claude-sonnet-4.5", "claude-sonnet-4.6", "gpt-5.1-codex-max", "gpt-5.1-codex-mini"]
  const rows = models.map((model, index) => timelineFixture(model, 200_000, 150_000 + index * 10_000))
  for (const width of [12, 20, 28, 45, 70, 100]) {
    const lines = renderTimeline(rows, hourlyTimeline, false, true, width)
    const squeezed = lines.join("\n").replace(/\s+/g, "")
    for (const model of models) {
      assert.ok(squeezed.includes(`●${model}`), `${width}: ${model} missing in:\n${lines.join("\n")}`)
    }

    for (const line of lines) {
      assert.ok(displayWidth(line) <= width, `${displayWidth(line)} > ${width}: ${line}`)
    }
  }
})

test("a model label that wraps keeps an indent and never takes the token count into the name", () => {
  const rows = [timelineFixture("gpt-6.2-astra", 1000, 0)]
  const lines = renderTimeline(rows, hourlyTimeline, false, true, 12)
  const start = lines.findIndex((line) => line.includes("●"))
  const label = lines.slice(start, lines.findIndex((line, index) => index > start && line.includes("0.00%")))
  assert.ok(label.length > 1, lines.join("\n"))
  assert.equal(label.join("").replace(/\s+/g, ""), "●gpt-6.2-astra")
  assert.ok(label.every((line) => line.startsWith(" ")), label.join("\n"))
})

test("a short model keeps its token count when only the aligned padding would overflow", () => {
  const rows = [timelineFixture("x", 1000, 1000), timelineFixture("claude-sonnet-4.6", 1000, 1000)]
  const lines = renderTimeline(rows, hourlyTimeline, false, false, 20)
  assert.ok(lines.includes("  * x 1K"), lines.join("\n"))
  assert.ok(lines.every((line) => displayWidth(line) <= 20))
})

test("wrapped model IDs that differ only in spacing still print differently", () => {
  const rows = [timelineFixture("abcdefghij k", 100, 100), timelineFixture("abcdefghij  k", 100, 100)]
  const text = renderTimeline(rows, hourlyTimeline, false, false, 12).join("\n")
  assert.ok(text.includes(" * abcdefghi\n j k"), text)
  assert.ok(text.includes(" * abcdefghi\n j  k"), text)
})

test("a wrapped model bullet adds no indent on a one-column terminal", () => {
  const rows = [timelineFixture("ab", 100, 100)]
  const lines = renderTimeline(rows, hourlyTimeline, false, false, 1)
  assert.ok(lines.includes("*"), lines.join("\n"))
  assert.ok(!lines.includes(" *"), lines.join("\n"))
})

test("a wrapped wide character fills a two-column terminal without an indent", () => {
  const rows = [timelineFixture("界", 100, 100)]
  const lines = renderTimeline(rows, hourlyTimeline, false, false, 2)
  assert.ok(lines.includes("界"), lines.join("\n"))
  assert.ok(!lines.includes(" 界"), lines.join("\n"))
})

test("a model ID too long to pass as call arguments still renders on a narrow terminal", () => {
  const model = "a".repeat(500_000)
  const rows = [timelineFixture(model, 100, 100)]
  for (const width of [3, 12]) {
    const lines = renderTimeline(rows, hourlyTimeline, false, false, width)
    assert.ok(lines.join("").replace(/\s+/g, "").includes(`*${model}`), `width ${width}`)
    assert.ok(lines.every((line) => displayWidth(line) <= width || !line.includes("a")))
  }
})

test("an unknown row's goal cell is muted, not painted as a failure", () => {
  const rows = [timelineFixture("unreported", 1000, null)]
  const line = renderCacheReport(rows, hourlyTimeline, true, true, 80, 4).find((text) => text.includes("unreported"))
  assert.ok(line)
  assert.ok(line.endsWith("\u001b[90m-\u001b[0m"), JSON.stringify(line))
})

test("narrow numeric rows keep the same visible text with or without styling", () => {
  const rows = [timelineFixture("one", 100, 0), timelineFixture("two", 100, 100)]
  for (const width of [10, 11, 12]) {
    const plain = renderTimeline(rows, hourlyTimeline, false, false, width)
    const styled = renderTimeline(rows, hourlyTimeline, true, false, width).map(stripVTControlCharacters)
    assert.deepEqual(styled, plain)
    assert.ok(plain.every((line) => displayWidth(line) <= width))
  }
})

test("stacked bucket labels preserve literal dollar signs and emphasize each wrapped piece", () => {
  const rows = [timelineFixture("gpt", 100, 90, "bucket $$1 $&")]
  assert.ok(renderTimeline(rows, hourlyTimeline, false, true, 40).includes("  bucket $$1 $&"))

  const repeated = [timelineFixture("gpt", 100, 90, "2026-11-01 01:00 UTC-04:00")]
  const lines = renderTimeline(repeated, hourlyTimeline, true, true, 16)
  for (const part of ["2026-11-01 01:00", "UTC-04:00"]) {
    assert.ok(lines.some((line) => line.includes(`\u001b[1m${part}\u001b[22m`)), part)
  }
})

test("a retained timeline can exceed the number of arguments accepted in a single function call", () => {
  const rows = Array.from({ length: 65_000 }, (_, index) => timelineFixture("m", 100, 95, String(index)))
  const lines = renderTimeline(rows, hourlyTimeline, false, false, 80)
  assert.equal(lines.filter((line) => line.includes("* m ")).length, rows.length)
  assert.ok(lines.some((line) => line.trimStart().startsWith("64999 ") && line.includes("95.00%")))
})

test("a model observed on multiple routes gets one weighted row, separate from the hour total", () => {
  const rows = [
    timelineFixture("model-a", 100, 100),
    { ...timelineFixture("model-a", 900, 0), route: "/chat/completions" as const },
    timelineFixture("model-b", 1000, 1000),
  ]
  const text = renderTimeline(rows, hourlyTimeline).join("\n")
  assertInOrder(text, [testBucket, "55.00%", "● model-a", "10.00%", "● model-b", "100.00%"])
  assert.equal(countOccurrences(text, "● model-a"), 1)
})

test("resolveCacheOptions defaults --timeline to hourly, supports --daily, and preserves filters and errors", () => {
  assert.deepEqual(resolveArgs({ goal: "95", timeline: true }), {
    view: "hourly",
    goal: 95,
    since: lastDay,
    timeline: true,
  })
  assert.deepEqual(resolveArgs({ goal: "95", hourly: true, timeline: true }), {
    view: "hourly",
    goal: 95,
    since: lastDay,
    timeline: true,
  })
  assert.deepEqual(resolveArgs({ goal: "95", daily: true, timeline: true }), {
    view: "daily",
    goal: 95,
    timeline: true,
  })
  assert.deepEqual(
    resolveArgs({ goal: "97.5", daily: true, since: "2d", model: " opus ", timeline: true }),
    {
      view: "daily",
      goal: 97.5,
      since: new Date("2026-10-01T12:00:00.000Z"),
      sinceGiven: true,
      model: "opus",
      timeline: true,
    },
  )
  assert.deepEqual(
    resolveArgs({ goal: "80", since: "6h", model: "gpt", timeline: true }),
    {
      view: "hourly",
      goal: 80,
      since: new Date("2026-10-03T06:00:00.000Z"),
      sinceGiven: true,
      model: "gpt",
      timeline: true,
    },
  )

  // Existing hourly + daily mutual exclusion still applies when --timeline is set.
  assert.throws(
    () => resolveArgs({ hourly: true, daily: true, timeline: true }),
    (error: unknown) => error instanceof CacheUsageError && /--hourly.*--daily/.test(error.message),
  )

  // Non-timeline option resolution stays unchanged.
  assert.deepEqual(resolveArgs({ goal: "95" }), { view: "summary", goal: 95, since: lastDay })
  assert.deepEqual(resolveArgs({ goal: "95", hourly: true }), { view: "hourly", goal: 95, since: lastDay })
  assert.deepEqual(resolveArgs({ goal: "95", daily: true }), { view: "daily", goal: 95 })
})

test("buildCacheTimeline aggregates ordered trend rows by token weight without rescanning or fabricating gaps", async () => {
  await writeLogs({
    [dated("2026-10-03")]: entries(
      // 12:00 local: 100/100 on /v1/messages + 0/900 on /chat/completions => 100/1000 = 10.00%.
      completion("2026-10-03T06:35:00.000Z", "path=/v1/messages http_status=200 body=complete model=claude-opus-5-5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=100"),
      completion("2026-10-03T06:40:00.000Z", "path=/chat/completions http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=900 output_tokens=10 cache_read_input_tokens=0"),
      // 13:00 local: known zero cache read with non-zero input => 0.00%.
      completion("2026-10-03T07:45:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=500 output_tokens=10 cache_read_input_tokens=0"),
      // 14:00 local: known zero input => hitRate null, knownRequests > 0 (n/a).
      completion("2026-10-03T08:45:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=0"),
      // 15:00 local: unknown-only => hitRate null, knownRequests === 0.
      completion("2026-10-03T09:45:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=400 output_tokens=10"),
      // 16:00 local intentionally omitted.
      // 17:00 local: 94,999 / 100,000 + unknown call => truncated 94.99%, below goal 95.4.
      completion("2026-10-03T11:35:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100000 cache_read_input_tokens=94999"),
      completion("2026-10-03T11:40:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=50000"),
      // 18:00 local: decimal-goal boundary 10,017 / 10,500 = 95.40% across two models.
      completion("2026-10-03T12:35:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=5000 cache_read_input_tokens=4770"),
      completion("2026-10-03T12:40:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=5500 cache_read_input_tokens=5247"),
    ),
  })

  const rows = await buildCacheReport({ view: "hourly", since: lastDay, goal: 95.4 })
  const buckets = aggregateTimeline(rows, 95.4)

  assert.deepEqual(buckets, [
    {
      bucket: "2026-10-03 12:00",
      requests: 2,
      unknownCacheRequests: 0,
      zeroCacheReadRequests: 1,
      totalInputTokens: 1000,
      cacheReadTokens: 100,
      uncachedInputTokens: 900,
      hitRate: 0.1,
      belowGoal: true,
    },
    {
      bucket: "2026-10-03 13:00",
      requests: 1,
      unknownCacheRequests: 0,
      zeroCacheReadRequests: 1,
      totalInputTokens: 500,
      cacheReadTokens: 0,
      uncachedInputTokens: 500,
      hitRate: 0,
      belowGoal: true,
    },
    {
      bucket: "2026-10-03 14:00",
      requests: 1,
      unknownCacheRequests: 0,
      zeroCacheReadRequests: 1,
      totalInputTokens: 0,
      cacheReadTokens: 0,
      uncachedInputTokens: 0,
      hitRate: null,
      belowGoal: false,
    },
    {
      bucket: "2026-10-03 15:00",
      requests: 1,
      unknownCacheRequests: 1,
      zeroCacheReadRequests: 0,
      totalInputTokens: 0,
      cacheReadTokens: 0,
      uncachedInputTokens: 0,
      hitRate: null,
      belowGoal: false,
    },
    {
      bucket: "2026-10-03 17:00",
      requests: 2,
      unknownCacheRequests: 1,
      zeroCacheReadRequests: 0,
      totalInputTokens: 100000,
      cacheReadTokens: 94999,
      uncachedInputTokens: 5001,
      hitRate: 94999 / 100000,
      belowGoal: true,
    },
    {
      bucket: "2026-10-03 18:00",
      requests: 2,
      unknownCacheRequests: 0,
      zeroCacheReadRequests: 0,
      totalInputTokens: 10500,
      cacheReadTokens: 10017,
      uncachedInputTokens: 483,
      hitRate: 10017 / 10500,
      belowGoal: false,
    },
  ])
})

test("timeline renders unstyled horizontal bars with concise title, 0-100% scale, ok/below/- goal column, and distinct zero/n/a/unknown", async () => {
  await writeLogs({
    [dated("2026-10-03")]: entries(
      // 11:00 local (05:35Z): tiny non-zero rate 0.35% => non-empty sliver.
      completion("2026-10-03T05:35:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=10000 output_tokens=10 cache_read_input_tokens=35"),
      // 12:00 local (06:35Z & 06:40Z): 100/100 on /v1/messages + 0/900 on /chat/completions => 10.00%.
      completion("2026-10-03T06:35:00.000Z", "path=/v1/messages http_status=200 body=complete model=claude-opus-5-5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=100"),
      completion("2026-10-03T06:40:00.000Z", "path=/chat/completions http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=900 output_tokens=10 cache_read_input_tokens=0"),
      // 13:00 local (07:45Z): known zero cache read with non-zero input => 0.00%.
      completion("2026-10-03T07:45:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=500 output_tokens=10 cache_read_input_tokens=0"),
      // 14:00 local (08:45Z): known zero input => n/a.
      completion("2026-10-03T08:45:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=0"),
      // 15:00 local (09:45Z): no cache_read_input_tokens => unknown.
      completion("2026-10-03T09:45:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=400 output_tokens=10"),
      // 16:00 local intentionally omitted to verify no zero fill or interpolation.
      // 17:00 local (11:35Z): 99.99% (distinct from full 100.00% bar).
      completion("2026-10-03T11:35:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=10000 output_tokens=10 cache_read_input_tokens=9999"),
      // 18:00 local (12:35Z): 100.00% (full bar).
      completion("2026-10-03T12:35:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=1000 output_tokens=10 cache_read_input_tokens=1000"),
    ),
  })

  const options: CacheReportOptions & { timeline: true } = {
    view: "hourly",
    since: lastDay,
    goal: 95,
    timeline: true,
  }
  const rows = await buildCacheReport(options)
  const plainHourlyRows = await buildCacheReport({ view: "hourly", since: lastDay, goal: 95 })

  assert.deepEqual(rows, plainHourlyRows)

  const lines = renderTimeline(rows, options, false, true, 80)
  const text = lines.join("\n")

  for (const line of lines) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
    assert.equal(line, line.trimEnd(), `Trailing whitespace on line: ${JSON.stringify(line)}`)
  }

  // Concise heading names timeline and numeric goal, replacing the per-model table.
  assert.equal(lines[0], "Cache timeline (hourly) · goal 95% · last 24 h")
  assert.doesNotMatch(text, /^\s*HOUR\s+MODEL\s+KNOWN\/ALL/m)
  assert.match(text, /HOUR\s+0%\s+50%\s+100%\s+HIT RATE\s+GOAL/)
  assert.match(text, /observed.*hours/i)

  // Full local timestamps appear in chronological order; unobserved 16:00 is omitted.
  assertInOrder(text, [
    "2026-10-03 11:00",
    "2026-10-03 12:00",
    "2026-10-03 13:00",
    "2026-10-03 14:00",
    "2026-10-03 15:00",
    "2026-10-03 17:00",
    "2026-10-03 18:00",
  ])
  assert.ok(!text.includes("16:00"), `Unobserved gap bucket 16:00 must not appear:\n${text}`)

  // Token-weighted rate is 10.00%, not the unweighted 50.00% mean.
  assert.equal(countOccurrences(text, "10.00%"), 1, text)
  assert.ok(!text.includes("50.00%"), `Unweighted mean 50.00% must not appear:\n${text}`)

  const lineFor = (label: string): string => {
    const match = lines.find((line) => line.includes(label))
    assert.ok(match !== undefined, `Missing bucket row for ${label} in:\n${text}`)
    return match
  }

  const line11 = lineFor("2026-10-03 11:00")
  const line12 = lineFor("2026-10-03 12:00")
  const line13 = lineFor("2026-10-03 13:00")
  const line14 = lineFor("2026-10-03 14:00")
  const line15 = lineFor("2026-10-03 15:00")
  const line17 = lineFor("2026-10-03 17:00")
  const line18 = lineFor("2026-10-03 18:00")

  // Plain-text goal statuses and exact values.
  assert.match(line11, /0\.35%\s+below$/)
  assert.match(line12, /10\.00%\s+below$/)
  assert.match(line13, /0\.00%\s+below$/)
  assert.match(line14, /n\/a\s+-$/)
  assert.match(line15, /unknown\s+-$/)
  assert.match(line17, /99\.99%\s+ok$/)
  assert.match(line18, /100\.00%\s+ok$/)

  // 0.00%, n/a, and unknown have visually distinct tracks.
  assert.equal(eighthScore(barInterior(line13, true)), 0)
  assert.ok(!line14.includes("│"), line14)
  assert.ok(line14.includes("–"), line14)
  assert.ok(!line15.includes("│"), line15)
  assert.ok(line15.includes("···"), line15)

  // Scale fidelity: 0% < 0.35% < 10.00% < 99.99% < 100.00%.
  const score0 = eighthScore(barInterior(line13, true))
  const scoreTiny = eighthScore(barInterior(line11, true))
  const scoreTen = eighthScore(barInterior(line12, true))
  const scoreNearFull = eighthScore(barInterior(line17, true))
  const scoreFull = eighthScore(barInterior(line18, true))

  assert.ok(score0 === 0 && scoreTiny > score0 && scoreTen > scoreTiny && scoreNearFull > scoreTen && scoreFull > scoreNearFull)

  // Footnotes summarize goal compliance, token weighting, legend, and unknown call count.
  assert.match(text, /3 of 5 hours with a known rate are below the 95% goal\./)
  assert.match(text, /unknown = no cache_read_input_tokens logged/)
  assert.match(text, /n\/a = known caching with 0 input\s+tokens/)
  assert.match(text, /HIT RATE leaves out 1 call that logged no cache_read_input_tokens\./)

  // Wide terminal (120 cols) caps bar interior width at 40 cells.
  const wideLines = renderTimeline(rows, options, false, true, 120)
  const wide18 = wideLines.find((line) => line.includes("2026-10-03 18:00"))
  assert.ok(wide18 !== undefined)
  assert.equal(displayWidth(barInterior(wide18, true)), 40)
})

test("timeline excludes unknown calls from mixed buckets and truncates weighted rates at the goal boundary", async () => {
  await writeLogs({
    [dated("2026-10-03")]: entries(
      // 12:00 local: 94,999 / 100,000 = 94.999% (truncated to 94.99%, below goal 95) plus an
      // unknown-cache call on another model whose tokens must stay out of the denominator.
      completion("2026-10-03T06:35:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100000 cache_read_input_tokens=94999"),
      completion("2026-10-03T06:40:00.000Z", "path=/chat/completions http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=50000"),
      // 13:00 local: two models whose weighted sum lands exactly on goal (380 + 570) / (400 + 600) = 95.00%.
      completion("2026-10-03T07:35:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=400 cache_read_input_tokens=380"),
      completion("2026-10-03T07:40:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=600 cache_read_input_tokens=570"),
    ),
  })

  const options: CacheReportOptions & { timeline: true } = {
    view: "hourly",
    since: lastDay,
    goal: 95,
    timeline: true,
  }
  const rows = await buildCacheReport(options)
  const text = renderTimeline(rows, options, false, true, 80).join("\n")

  assertInOrder(text, ["2026-10-03 12:00", "2026-10-03 13:00"])
  assert.match(text, /94\.99%\s+below$/m)
  assert.match(text, /95\.00%\s+ok$/m)
  assert.match(text, /1 of 2 hours with a known rate is below the 95% goal\./)
  assert.match(text, /1 call that logged no cache_read_input_tokens/)
})

test("timeline preserves full DST-disambiguated repeated hours in order without clipping on narrow terminals", async () => {
  await inTimeZone("America/New_York", async () => {
    await writeLogs({
      [dated("2026-11-01")]: entries(
        // 00:30 EDT (UTC-04:00): 90.00%.
        completion("2026-11-01T04:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=90"),
        // 01:30 EDT (UTC-04:00): two models (90/100 + 70/100) => weighted 80.00%.
        completion("2026-11-01T05:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=90"),
        completion("2026-11-01T05:35:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=100 cache_read_input_tokens=70"),
        // 01:30 EST (UTC-05:00): 25.00%.
        completion("2026-11-01T06:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=25"),
        // 02:30 EST (UTC-05:00): 50.00%.
        completion("2026-11-01T07:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=50"),
      ),
    })

    const options: CacheReportOptions & { timeline: true } = {
      view: "hourly",
      since: new Date("2026-11-01T00:00:00.000Z"),
      sinceGiven: true,
      goal: 95,
      timeline: true,
    }
    const rows = await buildCacheReport(options)

    assert.deepEqual(
      aggregateTimeline(rows, 95).map((entry) => [entry.bucket, entry.hitRate]),
      [
        ["2026-11-01 00:00", 0.9],
        ["2026-11-01 01:00 UTC-04:00", 0.8],
        ["2026-11-01 01:00 UTC-05:00", 0.25],
        ["2026-11-01 02:00", 0.5],
      ],
    )

    for (const width of [80, 50, 40, 28]) {
      const lines = renderTimeline(rows, options, false, true, width)
      const text = lines.join("\n")

      assertInOrder(text, [
        "2026-11-01 00:00",
        "2026-11-01 01:00 UTC-04:00",
        "2026-11-01 01:00 UTC-05:00",
        "2026-11-01 02:00",
      ])
      assertInOrder(text, ["90.00%", "80.00%", "25.00%", "50.00%"])
      const firstHour = text.slice(text.indexOf("01:00 UTC-04:00"), text.indexOf("01:00 UTC-05:00"))
      const secondHour = text.slice(text.indexOf("01:00 UTC-05:00"), text.indexOf("02:00", text.indexOf("01:00 UTC-05:00")))
      assertInOrder(firstHour, ["80.00%", "● claude-opus-5.5", "90.00%", "● gpt-5.5", "70.00%"])
      assertInOrder(secondHour, ["25.00%", "● claude-opus-5.5", "25.00%"])
      assert.ok(!secondHour.includes("gpt-5.5"))

      for (const line of lines) {
        assert.ok(displayWidth(line) <= width, `Width ${width} overflow (${displayWidth(line)}): ${line}`)
        assert.equal(line, line.trimEnd())
      }
    }
  })

  await inTimeZone("Pacific/Chatham", async () => {
    await writeLogs({
      [dated("2026-04-05")]: entries(
        // Mid-hour fall-back from 03:45 UTC+13:45 to 02:45 UTC+12:45: both 02:00 and 03:00 repeat.
        completion("2026-04-04T12:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=10"),
        completion("2026-04-04T13:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=20"),
        completion("2026-04-04T14:05:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=30"),
        completion("2026-04-04T14:30:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=40"),
      ),
    })

    const options: CacheReportOptions & { timeline: true } = {
      view: "hourly",
      since: new Date("2026-04-04T00:00:00.000Z"),
      sinceGiven: true,
      goal: 95,
      timeline: true,
    }
    const rows = await buildCacheReport(options)

    assert.deepEqual(
      aggregateTimeline(rows, 95).map((entry) => [entry.bucket, entry.hitRate]),
      [
        ["2026-04-05 02:00 UTC+13:45", 0.1],
        ["2026-04-05 03:00 UTC+13:45", 0.2],
        ["2026-04-05 02:00 UTC+12:45", 0.3],
        ["2026-04-05 03:00 UTC+12:45", 0.4],
      ],
    )

    for (const width of [80, 40, 28]) {
      const lines = renderTimeline(rows, options, false, true, width)
      const text = lines.join("\n")

      assertInOrder(text, [
        "2026-04-05 02:00 UTC+13:45",
        "2026-04-05 03:00 UTC+13:45",
        "2026-04-05 02:00 UTC+12:45",
        "2026-04-05 03:00 UTC+12:45",
      ])
      assertInOrder(text, ["10.00%", "20.00%", "30.00%", "40.00%"])

      for (const line of lines) {
        assert.ok(displayWidth(line) <= width, `Width ${width} overflow (${displayWidth(line)}): ${line}`)
      }
    }
  })
})

test("timeline supports --daily, --since, --model, --goal, wrapping long filters, and empty windows", async () => {
  await writeLogs({
    [dated("2026-09-29")]: entries(
      completion("2026-09-29T10:00:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=50"),
    ),
    // 2026-09-30 and 2026-10-02 intentionally omitted.
    [dated("2026-10-01")]: entries(
      completion("2026-10-01T10:00:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=100 cache_read_input_tokens=100"),
      completion("2026-10-01T10:05:00.000Z", "path=/responses http_status=200 body=complete model=gpt-6.2-astra terminal=true input_tokens=300 cache_read_input_tokens=0"),
    ),
    [dated("2026-10-03")]: entries(
      completion("2026-10-03T10:00:00.000Z", "path=/responses http_status=200 body=complete model=gpt-6.2-astra terminal=true input_tokens=200 cache_read_input_tokens=170"),
    ),
  })

  // Unfiltered --daily timeline covers all retained days with weighted totals and no gap fill.
  const dailyOptions = resolveArgs({ daily: true, timeline: true })
  const dailyRows = await buildCacheReport(dailyOptions)
  const dailyLines = renderTimeline(dailyRows, dailyOptions, false, true, 80)
  const dailyText = dailyLines.join("\n")

  assert.equal(dailyLines[0], "Cache timeline (daily) · goal 95% · all retained logs")
  assert.doesNotMatch(dailyText, /^\s*DAY\s+MODEL\s+KNOWN\/ALL/m)
  assertInOrder(dailyText, ["2026-09-29", "2026-10-01", "2026-10-03"])
  assert.ok(!dailyText.includes("2026-09-30"), dailyText)
  assert.ok(!dailyText.includes("2026-10-02"), dailyText)
  // 2026-10-01 weighted across both models: (100 + 0) / (100 + 300) = 25.00%.
  assertInOrder(dailyText, ["50.00%", "25.00%", "85.00%"])

  // Filtered --daily with --since, --model, and --goal narrows days, models, and threshold.
  const filteredOptions = resolveArgs({
    daily: true,
    since: "2026-10-01",
    model: "gpt",
    goal: "80",
    timeline: true,
  })
  const filteredRows = await buildCacheReport(filteredOptions)
  const filteredLines = renderTimeline(filteredRows, filteredOptions, false, true, 40)
  const filteredText = filteredLines.join("\n")

  assert.ok(!filteredText.includes("2026-09-29"), filteredText)
  assertInOrder(filteredText, ["2026-10-01", "2026-10-03"])
  assert.match(filteredText, /Cache timeline \(daily\)/)
  assert.match(filteredText, /since 2026-10-01 00:00/)
  assert.match(filteredText, /models matching\s+"gpt"/)
  assert.match(filteredText, /goal 80%/)
  assertInOrder(filteredText, ["0.00%", "85.00%"])
  assert.match(filteredText, /85\.00%\s+ok$/m)

  for (const line of filteredLines) {
    assert.ok(displayWidth(line) <= 40, `Width 40 overflow (${displayWidth(line)}): ${line}`)
  }

  // Empty window wraps cleanly to terminal width.
  const emptyOptions = resolveArgs({ model: "no-such-model", timeline: true })
  const emptyRows = await buildCacheReport(emptyOptions)
  const emptyWide = renderTimeline(emptyRows, emptyOptions, false, true, 80)
  const emptyNarrow = renderTimeline(emptyRows, emptyOptions, false, true, 40)

  assert.deepEqual(emptyRows, [])
  assert.match(emptyWide[0], /^No prompt-cache data in the last 24 h, models matching "no-such-model"\.$/)

  for (const line of emptyNarrow) {
    assert.ok(displayWidth(line) <= 40, `Empty state width 40 overflow (${displayWidth(line)}): ${line}`)
  }
})

test("timeline supports ASCII, styled and plain data parity, stacked narrow layout, and compact metrics", async () => {
  await writeLogs({
    [dated("2026-10-03")]: entries(
      completion("2026-10-03T06:35:00.000Z", "path=/v1/messages http_status=200 body=complete model=claude-opus-5-5 terminal=true input_tokens=0 cache_read_input_tokens=100"),
      completion("2026-10-03T06:40:00.000Z", "path=/chat/completions http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=900 cache_read_input_tokens=0"),
      completion("2026-10-03T07:45:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=500 cache_read_input_tokens=0"),
      completion("2026-10-03T08:45:00.000Z", "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=0 cache_read_input_tokens=0"),
      completion("2026-10-03T09:45:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=400"),
      completion("2026-10-03T11:45:00.000Z", "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=1000 cache_read_input_tokens=960"),
    ),
  })

  const options: CacheReportOptions & { timeline: true } = {
    view: "hourly",
    since: lastDay,
    goal: 95,
    timeline: true,
  }
  const rows = await buildCacheReport(options)

  // Styling preserves every data row. Only the explanatory color key is additional.
  const plainUnicode = renderTimeline(rows, options, false, true, 80)
  assert.ok(plainUnicode.every((line) => !line.includes("\u001b")))
  for (const depth of [4, 8, 24] as const) {
    const styled = renderCacheReport(rows, options, true, true, 80, depth)
    const explanation = stripVTControlCharacters(styled.at(-1)!)
    assert.equal(explanation, "■ at or above 95%  ■ within 5 points  ■ further below")
    assert.deepEqual(styled.slice(0, -1).map(stripVTControlCharacters), plainUnicode)
    const modelRows = styled.filter((line) => line.includes("● gpt-5.5"))
    assert.ok(modelRows.length > 1)
    const codes = modelRows.map((line) => /\u001b\[([0-9;]+)m● gpt-5\.5/.exec(line)?.[1])
    assert.ok(codes[0])
    assert.ok(codes.every((code) => code === codes[0]))
  }

  // ASCII mode uses strictly printable ASCII characters, |/#/: bars, . unknown, - n/a, and ok/below/-.
  const plainAscii = renderTimeline(rows, options, false, false, 80)
  const asciiText = plainAscii.join("\n")

  for (const line of plainAscii) {
    assert.match(line, /^[\x20-\x7e]*$/, `Non-ASCII character in ASCII mode: ${JSON.stringify(line)}`)
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
    assert.equal(line, line.trimEnd())
  }

  assert.equal(plainAscii[0], "Cache timeline (hourly) - goal 95% - last 24 h")
  assert.match(asciiText, /\|[#:]+\s*\|.*10\.00%\s+below$/m)
  assert.match(asciiText, /\|\s+\|.*0\.00%\s+below$/m)
  assert.match(asciiText, / - +n\/a +-$/m)
  assert.match(asciiText, / \.{10,} +unknown +-$/m)
  assert.match(asciiText, /\|[#:]+\s*\|.*96\.00%\s+ok$/m)

  // 40-column narrow layout stacks each bucket above its bar and fits strictly within 40 columns.
  const narrow40 = renderTimeline(rows, options, false, true, 40)
  const narrow40Text = narrow40.join("\n")

  assertInOrder(narrow40Text, [
    "2026-10-03 12:00",
    "10.00%",
    "2026-10-03 13:00",
    "0.00%",
    "2026-10-03 14:00",
    "n/a",
    "2026-10-03 15:00",
    "unknown",
    "2026-10-03 17:00",
    "96.00%",
  ])
  assert.ok(narrow40.some((line) => line.includes("│")), narrow40Text)

  for (const line of narrow40) {
    assert.ok(displayWidth(line) <= 40, `Width 40 overflow (${displayWidth(line)}): ${line}`)
    assert.equal(line, line.trimEnd())
  }

  // Ultra-narrow 28-column terminal falls back to stacked numeric rows without overflow.
  const narrow28 = renderTimeline(rows, options, false, true, 28)
  const narrow28Text = narrow28.join("\n")

  assertInOrder(narrow28Text, ["2026-10-03 12:00", "10.00%", "0.00%", "n/a", "unknown", "96.00%"])

  for (const line of narrow28) {
    assert.ok(displayWidth(line) <= 28, `Width 28 overflow (${displayWidth(line)}): ${line}`)
    assert.equal(line, line.trimEnd())
  }
})

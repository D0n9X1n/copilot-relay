import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"

import type { CacheRow } from "../../src/lib/cache-report"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// paths.ts resolves the home directory when it is imported, so it is redirected first. Node reads
// USERPROFILE on Windows and HOME elsewhere, so testHomeEnv sets both.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-cache-timeline-cli-"))
Object.assign(process.env, testHomeEnv(home))

// Fixed non-DST zone with a half-hour offset so local bucket dates and hours differ from UTC.
const defaultTz = "Asia/Kolkata"
process.env.TZ = defaultTz

const { getLogPath, paths } = await import("../../src/lib/paths")
const { displayWidth, unicodeEnabled } = await import("../../src/lib/terminal")

assert.ok(paths.logsDir.startsWith(home), paths.logsDir)

test.after(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

const entry = new URL("../../src/main.ts", import.meta.url)
const cwd = fileURLToPath(new URL("../../", import.meta.url))
const networkFixture = new URL("../fixtures/network.ts", import.meta.url)

// Every directory and file under a directory, with each file's content.
const snapshot = async (directory: string): Promise<Array<string>> => {
  const listed: Array<string> = []

  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const itemPath = path.join(directory, item.name)

    if (item.isDirectory()) {
      listed.push(`${itemPath}${path.sep}`, ...(await snapshot(itemPath)))
    } else {
      listed.push(`${itemPath}: ${await fs.readFile(itemPath, "utf8")}`)
    }
  }

  return listed.sort()
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

interface RunOptions {
  baseEnv?: NodeJS.ProcessEnv
  env?: NodeJS.ProcessEnv
  columns?: number
  unicode?: boolean
}

const terminalEncodingKeys = ["LANG", "LC_ALL", "LC_CTYPE", "TERM_PROGRAM", "WT_SESSION"] as const

const stripEnvKeys = (base: NodeJS.ProcessEnv, names: ReadonlyArray<string>): NodeJS.ProcessEnv => {
  const drop = new Set(names.map((name) => name.toLowerCase()))
  const cleaned: NodeJS.ProcessEnv = {}

  for (const [key, value] of Object.entries(base)) {
    if (!drop.has(key.toLowerCase()) && value !== undefined) {
      cleaned[key] = value
    }
  }

  return cleaned
}

// Builds a deterministic child environment across Unix and Windows.
// Unix unicodeEnabled reads LC_ALL/LC_CTYPE/LANG; Windows reads WT_SESSION/TERM_PROGRAM.
// Case-insensitive stripping prevents inherited markers or mixed-case Windows keys from leaking.
const childEnv = (
  base: NodeJS.ProcessEnv,
  unicode: boolean,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv => {
  const cleaned = stripEnvKeys(base, ["TZ", "NO_COLOR", "FORCE_COLOR", ...terminalEncodingKeys, ...Object.keys(extra)])
  const env: NodeJS.ProcessEnv = {
    ...cleaned,
    TZ: defaultTz,
    NO_COLOR: "1",
    ...(unicode
      ? { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", WT_SESSION: "test" }
      : { LANG: "C", LC_ALL: "C" }),
  }

  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key]
    } else {
      env[key] = value
    }
  }

  return env
}

const run = async (args: Array<string>, options: RunOptions = {}): Promise<CliResult> => {
  const before = await snapshot(home)
  const columnsPatch = options.columns === undefined
    ? ""
    : `Object.defineProperty(process.stdout, "columns", { value: ${options.columns}, configurable: true });`
  const script = `
    const { refuseExternalConnections } = await import(${JSON.stringify(networkFixture.href)});
    refuseExternalConnections();
    globalThis.fetch = async () => {
      throw new Error("UNEXPECTED_NETWORK_ACCESS");
    };
    ${columnsPatch}
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(entry))}, ...${JSON.stringify(args)}];
    await import(${JSON.stringify(entry.href)});
  `
  const env = childEnv(options.baseEnv ?? process.env, options.unicode ?? true, options.env)
  const result = await new Promise<CliResult>((resolve, reject) => {
    const child = execFile(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd,
      timeout: 60_000,
      env,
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

  // Read-only guarantee: running cache never creates, edits, or removes files under home.
  assert.deepEqual(await snapshot(home), before)
  assert.doesNotMatch(result.stdout + result.stderr, /UNEXPECTED_NETWORK_ACCESS/)

  return result
}

const completion = (time: Date, fields: string): string =>
  `${time.toISOString()} info request_id=req upstream_request_id=up completion ${fields}\n`

// Deterministic synthetic timeline logs placed inside the last 24 hours on local hour boundaries,
// plus an older day to exercise --daily and --since without relying on wall-clock hour alignment.
const baseHour = new Date()
baseHour.setUTCMinutes(0, 0, 0)
const hourAt = (hoursAgo: number, minuteOffset: number): Date =>
  new Date(baseHour.getTime() - hoursAgo * 3_600_000 + minuteOffset * 60_000)

const twoDigits = (value: number): string => String(value).padStart(2, "0")
const localDateLabel = (date: Date): string =>
  `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`
const localBucketLabel = (date: Date): string =>
  `${localDateLabel(date)} ${twoDigits(date.getHours())}:00`

// Bucket A (5h ago): 100/100 read on /v1/messages + 0/900 read on /chat/completions => 10.00%.
const bucketWeightedA = hourAt(5, 10)
const bucketWeightedB = hourAt(5, 15)
// Bucket B (4h ago): known zero input => n/a.
const bucketZeroInput = hourAt(4, 10)
// Bucket C (3h ago): unknown cache read => unknown.
const bucketUnknown = hourAt(3, 10)
// Bucket D (2h ago): known non-zero input with zero cache read => 0.00%.
const bucketZeroRate = hourAt(2, 10)
// Bucket E (1h ago): high hit rate => 96.00%.
const bucketHigh = hourAt(1, 10)
// Older day (4 days ago): outside default 24h hourly window, included in --daily.
const olderDay = hourAt(96, 10)

const fixtureEntries: Array<[Date, string]> = [
  [olderDay, "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=200 output_tokens=10 cache_read_input_tokens=150"],
  [bucketWeightedA, "path=/v1/messages http_status=200 body=complete model=claude-opus-5-5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=100"],
  [bucketWeightedB, "path=/chat/completions http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=900 output_tokens=10 cache_read_input_tokens=0"],
  [bucketZeroInput, "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=0 output_tokens=10 cache_read_input_tokens=0"],
  [bucketUnknown, "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=400 output_tokens=10"],
  [bucketZeroRate, "path=/responses http_status=200 body=complete model=gpt-5.5 terminal=true input_tokens=500 output_tokens=10 cache_read_input_tokens=0"],
  [bucketHigh, "path=/chat/completions http_status=200 body=complete model=claude-opus-5.5 terminal=true input_tokens=1000 output_tokens=10 cache_read_input_tokens=960"],
]

await fs.mkdir(paths.logsDir, { recursive: true })

for (const [time, fields] of fixtureEntries) {
  await fs.appendFile(getLogPath(time), completion(time, fields))
}

const assertInOrder = (text: string, needles: Array<string>): void => {
  let cursor = -1

  for (const needle of needles) {
    const found = text.indexOf(needle, cursor + 1)
    assert.ok(found > cursor, `Expected ${JSON.stringify(needle)} after offset ${cursor} in:\n${text}`)
    cursor = found
  }
}

test("cache --timeline charts weighted hourly buckets with 10.00%, n/a, unknown, and 0.00% distinct", async () => {
  const result = await run(["cache", "--timeline"], { columns: 80 })

  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.doesNotMatch(result.stdout, /\u001b\[/)

  const lines = result.stdout.trimEnd().split("\n")
  assert.equal(lines[0], "Cache timeline (hourly) · goal 95% · last 24 h")
  assert.doesNotMatch(result.stdout, /^\s*HOUR\s+MODEL\s+KNOWN\/ALL/m)
  assert.match(result.stdout, /HOUR\s+0%\s+50%\s+100%\s+HIT RATE\s+GOAL/)

  for (const line of lines) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
  }

  assertInOrder(result.stdout, [
    localBucketLabel(bucketWeightedA),
    localBucketLabel(bucketZeroInput),
    localBucketLabel(bucketUnknown),
    localBucketLabel(bucketZeroRate),
    localBucketLabel(bucketHigh),
  ])
  assertInOrder(result.stdout, ["10.00%", "n/a", "unknown", "0.00%", "96.00%"])
  assert.match(result.stdout, /10\.00%\s+below$/m)
  assert.match(result.stdout, /n\/a\s+-$/m)
  assert.match(result.stdout, /unknown\s+-$/m)
  assert.match(result.stdout, /0\.00%\s+below$/m)
  assert.match(result.stdout, /96\.00%\s+ok$/m)
  assert.ok(!result.stdout.includes("50.00%"), result.stdout)
  assert.ok(!result.stdout.includes(localDateLabel(olderDay)), result.stdout)
  assert.match(result.stdout, /1 call that logged no cache_read_input_tokens/)
})

test("cache --timeline selects the requested color depth on an ASCII pipe and honors NO_COLOR", async () => {
  for (const [force, pattern] of [["1", /\u001b\[9[456]m\* /], ["2", /\u001b\[38;5;\d+m\* /], ["3", /\u001b\[38;2;\d+;\d+;\d+m\* /]] as const) {
    const result = await run(["cache", "--timeline"], { columns: 80, unicode: false, env: { NO_COLOR: undefined, FORCE_COLOR: force } })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, pattern)
    assert.match(result.stdout, /# at or above 95%/)
    assert.match(stripVTControlCharacters(result.stdout), /^[\x20-\x7e\r\n]+$/)
  }

  const disabled = await run(["cache", "--timeline"], { columns: 80, unicode: false, env: { FORCE_COLOR: "3", NO_COLOR: "1" } })
  assert.equal(disabled.code, 0, disabled.stderr)
  assert.doesNotMatch(disabled.stdout, /\u001b\[|# at or above/)
  assert.match(disabled.stdout, /\* gpt-5\.5/)
})

test("cache --timeline --json emits the exact same rows as explicit --hourly/--daily --json", async () => {
  const timelineHourly = await run(["cache", "--timeline", "--json"])
  const plainHourly = await run(["cache", "--hourly", "--json"])

  assert.equal(timelineHourly.code, 0, timelineHourly.stderr)
  assert.equal(plainHourly.code, 0, plainHourly.stderr)
  assert.equal(timelineHourly.stdout, plainHourly.stdout)

  const timelineDaily = await run(["cache", "--timeline", "--daily", "--json"])
  const plainDaily = await run(["cache", "--daily", "--json"])

  assert.equal(timelineDaily.code, 0, timelineDaily.stderr)
  assert.equal(plainDaily.code, 0, plainDaily.stderr)
  assert.equal(timelineDaily.stdout, plainDaily.stdout)

  const rows = JSON.parse(timelineDaily.stdout) as Array<CacheRow>
  assert.ok(rows.some((row) => row.bucket === localDateLabel(olderDay)))

  // Existing --hourly table output without --timeline remains unchanged.
  const plainTable = await run(["cache", "--hourly"])
  assert.equal(plainTable.code, 0, plainTable.stderr)
  assert.match(plainTable.stdout, /^ {2}HOUR +MODEL +KNOWN\/ALL +TOKENS +HIT RATE$/m)
})

test("cache --timeline honors --daily, --model, --goal, ASCII locale, narrow width, and rejects --hourly --daily", async () => {
  const dailyFiltered = await run(
    ["cache", "--timeline", "--daily", "--model", "claude-opus-5.5", "--goal", "70"],
    { unicode: false, columns: 80 },
  )

  assert.equal(dailyFiltered.code, 0, dailyFiltered.stderr)
  assert.match(dailyFiltered.stdout, /^[\x20-\x7e\n]*$/)
  assert.match(dailyFiltered.stdout, /^Cache timeline \(daily\) - goal 70%/m)
  assert.match(dailyFiltered.stdout, /all retained logs, models matching "claude-opus-5\.5"/)
  assertInOrder(dailyFiltered.stdout, [localDateLabel(olderDay), "75.00%"])
  assert.match(dailyFiltered.stdout, /75\.00%\s+ok$/m)

  const narrow = await run(["cache", "--timeline"], { columns: 40 })
  assert.equal(narrow.code, 0, narrow.stderr)
  assertInOrder(narrow.stdout, ["10.00%", "n/a", "unknown", "0.00%", "96.00%"])

  for (const line of narrow.stdout.trimEnd().split("\n")) {
    assert.ok(displayWidth(line) <= 40, `Width 40 overflow (${displayWidth(line)}): ${line}`)
  }

  const conflict = await run(["cache", "--timeline", "--hourly", "--daily"])
  assert.equal(conflict.code, 1)
  assert.equal(conflict.stdout, "")
  assert.match(conflict.stderr, /Choose one of --hourly and --daily\./)
})

test("child terminal fixture isolates Unicode and ASCII environments from inherited markers across platforms", async () => {
  const contaminatedBase: NodeJS.ProcessEnv = {
    ...process.env,
    WT_SESSION: "inherited-upper",
    wt_session: "inherited-lower",
    TERM_PROGRAM: "vscode",
    Term_Program: "mixed-case",
    LC_ALL: "en_US.UTF-8",
    lc_ctype: "UTF-8",
    LANG: "en_US.UTF-8",
  }

  const asciiEnv = childEnv(contaminatedBase, false)
  assert.deepEqual(
    Object.keys(asciiEnv).filter((key) => /^(?:wt_session|term_program|lc_ctype)$/i.test(key)),
    [],
  )
  assert.equal(asciiEnv.LC_ALL, "C")
  assert.equal(asciiEnv.LANG, "C")
  assert.equal(unicodeEnabled(asciiEnv, "win32"), false)
  assert.equal(unicodeEnabled(asciiEnv, "linux"), false)
  assert.equal(unicodeEnabled(asciiEnv, "darwin"), false)

  const unicodeFromContaminated = childEnv(contaminatedBase, true)
  assert.deepEqual(
    Object.keys(unicodeFromContaminated).filter((key) => /^(?:wt_session|term_program|lc_ctype)$/i.test(key)),
    ["WT_SESSION"],
  )
  assert.equal(unicodeFromContaminated.WT_SESSION, "test")
  assert.equal(unicodeEnabled(unicodeFromContaminated, "win32"), true)
  assert.equal(unicodeEnabled(unicodeFromContaminated, "linux"), true)
  assert.equal(unicodeEnabled(unicodeFromContaminated, "darwin"), true)

  const asciiHostBase: NodeJS.ProcessEnv = {
    ...stripEnvKeys(process.env, terminalEncodingKeys),
    LC_ALL: "C",
    LANG: "C",
  }
  const unicodeFromAsciiHost = childEnv(asciiHostBase, true)
  assert.equal(unicodeFromAsciiHost.WT_SESSION, "test")
  assert.equal(unicodeEnabled(unicodeFromAsciiHost, "win32"), true)
  assert.equal(unicodeEnabled(unicodeFromAsciiHost, "linux"), true)
  assert.equal(unicodeEnabled(unicodeFromAsciiHost, "darwin"), true)

  const asciiRun = await run(
    ["cache", "--timeline", "--daily", "--model", "claude-opus-5.5", "--goal", "70"],
    { baseEnv: contaminatedBase, unicode: false, columns: 80 },
  )
  assert.equal(asciiRun.code, 0, asciiRun.stderr)
  assert.match(asciiRun.stdout, /^[\x20-\x7e\n]*$/)
  assert.match(asciiRun.stdout, /^Cache timeline \(daily\) - goal 70%/m)

  const unicodeRun = await run(["cache", "--timeline"], { baseEnv: asciiHostBase, unicode: true, columns: 80 })
  assert.equal(unicodeRun.code, 0, unicodeRun.stderr)
  assert.equal(unicodeRun.stdout.trimEnd().split("\n")[0], "Cache timeline (hourly) · goal 95% · last 24 h")
})

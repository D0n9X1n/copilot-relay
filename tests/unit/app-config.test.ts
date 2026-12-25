import assert from "node:assert/strict"
import test from "node:test"

import {
  logLevels,
  normalizeApiKey,
  normalizeCopilotBaseUrl,
  normalizeLogLevel,
  normalizeThinkEffort,
  normalizeDailyBudgetUsd,
  normalizeUpstreamProxy,
  normalizeUpstreamTimeoutSeconds,
} from "../../src/lib/app-config"
import {
  registerSensitiveOrigin,
  scrubSensitiveUrls,
} from "../../src/lib/redact"

// Why: log level names are part of the user config contract. Unknown values
// should fail fast instead of silently changing production observability.
test("accepts only supported log levels", () => {
  assert.deepEqual([...logLevels], ["error", "info", "debug"])
  assert.equal(normalizeLogLevel("error"), "error")
  assert.equal(normalizeLogLevel("INFO"), "info")
  assert.equal(normalizeLogLevel("debug"), "debug")
})

// Why: old levels like warn/trace/silent used to exist, but the runtime should
// now stop on them so users fix stale config instead of getting surprising logs.
test("rejects removed log levels", () => {
  assert.throws(() => normalizeLogLevel("warn"), /Invalid logLevel/)
  assert.throws(() => normalizeLogLevel("warning"), /Invalid logLevel/)
  assert.throws(() => normalizeLogLevel("trace"), /Invalid logLevel/)
  assert.throws(() => normalizeLogLevel("silent"), /Invalid logLevel/)
})

// Why: config errors are logged at startup and on hot reload, and a value typed under the wrong
// key can be a credential that no log redaction knows about.
test("an invalid log level is rejected without repeating the value", () => {
  assert.throws(() => normalizeLogLevel("https://user:SYNTHETIC_SECRET@gateway.invalid"), (error: Error) => {
    assert.equal(error.message, "Invalid logLevel: expected one of error, info, debug")
    return true
  })
})

// Why: a missing key should still use the default config, while a malformed
// configured value should fail startup.
test("distinguishes missing and invalid log levels", () => {
  assert.equal(normalizeLogLevel(undefined), undefined)
  assert.throws(() => normalizeLogLevel(3), /expected one of/)
})

// Why: upstream timeouts are part of the runtime config contract. Missing values
// use the default, while malformed values should stop startup instead of
// silently disabling request cancellation.
test("accepts non-negative upstream timeouts with explicit zero disabling the deadline", () => {
  assert.equal(normalizeUpstreamTimeoutSeconds(undefined), undefined)
  assert.equal(normalizeUpstreamTimeoutSeconds("180"), 180)
  assert.equal(normalizeUpstreamTimeoutSeconds(45), 45)
  assert.equal(normalizeUpstreamTimeoutSeconds("0"), 0)
  assert.equal(normalizeUpstreamTimeoutSeconds(0), 0)

  for (const value of ["abc", "180junk", "1.5", "", -1, 1.5, Infinity, true]) {
    assert.throws(() => normalizeUpstreamTimeoutSeconds(value), /non-negative integer/)
  }
})

// Why: thinkEffort is the user's reasoning-effort knob. Every documented tier
// (including the newest "max") must normalize to itself, case-insensitively, so
// a valid config value is never silently downgraded to the default.
test("normalizes every supported configured think effort tier", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.equal(normalizeThinkEffort(effort), effort)
    assert.equal(normalizeThinkEffort(effort.toUpperCase()), effort)
  }
})

// Why: "minimal" is a legacy alias some clients still send; it must map to "low"
// rather than being rejected, to stay backward compatible.
test("maps legacy 'minimal' think effort to low", () => {
  assert.equal(normalizeThinkEffort("minimal"), "low")
  assert.equal(normalizeThinkEffort("MINIMAL"), "low")
})

test("rejects none and malformed explicit think effort instead of hiding them with defaults", () => {
  assert.equal(normalizeThinkEffort(undefined), undefined)

  for (const value of ["none", "NONE", "ultra", "maximum", "", 5, null, false]) {
    assert.throws(() => normalizeThinkEffort(value), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /Invalid thinkEffort/)
      assert.match(error.message, /Valid values: low, medium, high, xhigh, max/)
      assert.doesNotMatch(error.message, /Valid values: none/)
      return true
    })
  }
})

// Why: copilotBaseUrl is used as `${base}${path}` for every upstream call, so a
// value that is not an absolute HTTP(S) URL produces a confusing request-time
// failure rather than a clear startup one. Missing/blank keeps the existing
// normalizeString fallback behavior so the shipped default still applies.
test("accepts a missing or blank copilot base url", () => {
  assert.equal(normalizeCopilotBaseUrl(undefined), undefined)
  assert.equal(normalizeCopilotBaseUrl(""), undefined)
  assert.equal(normalizeCopilotBaseUrl("   "), undefined)
  assert.equal(normalizeCopilotBaseUrl(42), undefined)
})

// Why: the accepted value is what gets concatenated with request paths. Any
// URL-normalization here (adding a trailing slash, lowercasing the host,
// re-encoding) would silently change the request URL, so the trimmed original
// must come back byte-for-byte.
test("returns the accepted copilot base url exactly as written", () => {
  for (const value of [
    "https://api.githubcopilot.com",
    "https://gateway.example/tenant/v1",
    "https://Gateway.Example.COM/Tenant",
    "https://gateway.example:8443/base",
    "https://gateway.example/a%2Fb",
    "https://gateway.example/tenant?region=eu",
  ]) {
    assert.equal(normalizeCopilotBaseUrl(value), value)
    assert.equal(normalizeCopilotBaseUrl(`  ${value}  `), value)
  }
})

// Why: a local gateway over plain HTTP is a legitimate development setup and
// must not be swept up by the scheme check.
test("accepts http localhost copilot base urls", () => {
  assert.equal(
    normalizeCopilotBaseUrl("http://localhost:8080"),
    "http://localhost:8080",
  )
  assert.equal(
    normalizeCopilotBaseUrl("http://127.0.0.1:8080/base"),
    "http://127.0.0.1:8080/base",
  )
})

// Why: Undici accepts only absolute HTTP(S) URLs. Failing at config load names
// the bad key; failing at request time surfaces as an unrelated fetch error.
test("rejects malformed, relative and non-http copilot base urls", () => {
  for (const value of [
    "not a url",
    "/tenant/v1",
    "api.githubcopilot.com",
    "ftp://gateway.example",
    "file:///etc/passwd",
    "ws://gateway.example",
  ]) {
    assert.throws(() => normalizeCopilotBaseUrl(value), /Invalid copilotBaseUrl/)
  }
})

// Why: URL userinfo is a credential. Undici rejects it at request time anyway,
// so accepting it only buys a confusing failure plus a disclosure.
test("rejects copilot base urls carrying userinfo credentials", () => {
  for (const value of [
    "https://user:pass@gateway.example",
    "https://user@gateway.example",
    "https://:pass@gateway.example/tenant",
  ]) {
    assert.throws(() => normalizeCopilotBaseUrl(value), /Invalid copilotBaseUrl/)
  }
})

// Why: the error message is itself a disclosure surface — it reaches the
// terminal and, through the startup failure path, the log file. It must name
// the key and the rule without ever echoing the offending value.
test("never echoes the rejected copilot base url in the error", () => {
  const cases = [
    ["https://s3cr3t-user:s3cr3t-pass@gateway.example/tenant", "s3cr3t"],
    ["ftp://gateway.example/tenant-T0KEN-abc?q=T0KEN", "T0KEN"],
    ["not a url but LEAKY-VALUE", "LEAKY"],
  ] as const

  for (const [value, sentinel] of cases) {
    assert.throws(
      () => normalizeCopilotBaseUrl(value),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /Invalid copilotBaseUrl/)
        assert.ok(
          !error.message.includes(sentinel),
          `error message leaked ${sentinel}: ${error.message}`,
        )
        assert.ok(
          !error.message.includes("gateway.example"),
          `error message leaked the host: ${error.message}`,
        )
        return true
      },
    )
  }
})

// Why: the WHATWG URL parser normalizes backslashes to forward slashes for
// http(s) schemes, so a base URL written with backslashes parses cleanly,
// carries no userinfo, and is accepted. It must come back byte-for-byte like
// any other accepted value - which is what makes the backslash redaction tests
// in redact.test.ts cover real supported config rather than an impossible
// input.
test("accepts a backslash-normalized copilot base url unchanged", () => {
  const backslashUrl = "https://gateway.example\\tenant\\TOKEN"
  assert.equal(normalizeCopilotBaseUrl(backslashUrl), backslashUrl)
  assert.equal(normalizeCopilotBaseUrl(`  ${backslashUrl}  `), backslashUrl)

  const mixedUrl = "https://gateway.example/tenant\\TOKEN"
  assert.equal(normalizeCopilotBaseUrl(mixedUrl), mixedUrl)

  // Pins the normalization that makes these dangerous: the tail lands in the
  // path, so it is sent upstream and comes back in error payloads.
  assert.equal(new URL(backslashUrl).pathname, "/tenant/TOKEN")
  assert.equal(new URL(backslashUrl).origin, "https://gateway.example")
})

// Why: WHATWG accepts scheme-shorthand forms - `https:host/path`,
// `https:/host/path`, `https:\\host\path` - and normalizes every one of them to
// a real origin with the tail in the path, so each passes a protocol check and
// works upstream. None of them can be found again in arbitrary log text:
// practical URL detection anchors on a literal "://", and loosening it to chase
// a bare "https:" would match ordinary prose. Requiring the authority prefix is
// the one place this question has a definite answer.
test("rejects http(s) urls written without an explicit authority prefix", () => {
  for (const value of [
    "https:gateway.example/tenant/v1",
    "https:/gateway.example/tenant/v1",
    "https:\\\\gateway.example\\tenant\\v1",
    "http:gateway.example",
    "https:",
  ]) {
    assert.throws(() => normalizeCopilotBaseUrl(value), /Invalid copilotBaseUrl/)
  }
})

// Why: the scheme is case-insensitive to both the URL parser and the log
// scanner, so an uppercase conventional URL is an ordinary value. It must keep
// working and come back byte-for-byte, exactly like any other accepted form.
test("accepts an uppercase conventional scheme unchanged", () => {
  assert.equal(
    normalizeCopilotBaseUrl("HTTPS://gateway.example/tenant/v1"),
    "HTTPS://gateway.example/tenant/v1",
  )
  assert.equal(
    normalizeCopilotBaseUrl("Http://localhost:8080"),
    "Http://localhost:8080",
  )
})

// Why: this fix belongs at the validation boundary, and this test is the
// reason. The shorthand used to be accepted and stored verbatim, and no
// downstream redaction can rescue it - the scrubber anchors on "://", which the
// shorthand does not contain, so it silently no-ops. The value has to be
// refused before it can ever be registered as a policy or written to a log.
test("refuses shorthand at validation because redaction cannot catch it", () => {
  const shorthand = "https:gateway.example/tenant/SHORTHAND_SENTINEL"

  // 1. Rejected now, before anything could register a policy from it.
  assert.throws(
    () => normalizeCopilotBaseUrl(shorthand),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /Invalid copilotBaseUrl/)
      assert.ok(
        !error.message.includes("SHORTHAND_SENTINEL"),
        `error leaked the sentinel: ${error.message}`,
      )
      assert.ok(
        !error.message.includes("gateway.example"),
        `error leaked the host: ${error.message}`,
      )
      return true
    },
  )

  // 2. And this is why it must be rejected: even with the origin registered,
  // the scrubber leaves the shorthand completely untouched. The policy set is
  // process-wide, and the apostrophe test below registers an origin too; each
  // uses a host the other's input never contains, so run order cannot matter.
  registerSensitiveOrigin("https://gateway.example/tenant/SHORTHAND_SENTINEL")
  assert.equal(
    scrubSensitiveUrls(`copilot base url: ${shorthand}`),
    `copilot base url: ${shorthand}`,
  )
})

// Why: a raw apostrophe is the sharpest case. WHATWG accepts it and
// leaves it raw in the path, so the configured value keeps it - and every
// practical URL scanner treats a quote as a delimiter, because in rendered
// log text it usually is one. inspect() renders the value inside quotes, the
// match ends at the apostrophe, and the rest of the path prints in full. The
// other classes are the same problem: they are what tells a reader, and a
// scanner, where a URL ends. Percent-encoding keeps every one of them usable.
test("rejects raw delimiter characters in a copilot base url", () => {
  const cases: Array<[string, string]> = [
    ["https://gateway.example/tenant/APOS'D1_SENTINEL", "D1_SENTINEL"],
    ['https://gateway.example/tenant/QUOTE"D2_SENTINEL', "D2_SENTINEL"],
    ["https://gateway.example/tenant/TICK`D3_SENTINEL", "D3_SENTINEL"],
    ["https://gateway.example/tenant/LT<D4_SENTINEL", "D4_SENTINEL"],
    ["https://gateway.example/tenant/GT>D5_SENTINEL", "D5_SENTINEL"],
    ["https://gateway.example/tenant/SPACE D6_SENTINEL", "D6_SENTINEL"],
    ["https://gateway.example/tenant/TAB\tD7_SENTINEL", "D7_SENTINEL"],
    ["https://gateway.example/tenant/NL\nD8_SENTINEL", "D8_SENTINEL"],
    ["https://gateway.example/tenant/BEL\u0007D9_SENTINEL", "D9_SENTINEL"],
    ["https://gateway.example/tenant/DEL\u007FD10_SENTINEL", "D10_SENTINEL"],
  ]

  for (const [value, sentinel] of cases) {
    assert.throws(
      () => normalizeCopilotBaseUrl(value),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /Invalid copilotBaseUrl/)
        assert.match(error.message, /percent-encoded/)
        assert.ok(
          !error.message.includes(sentinel),
          `error leaked ${sentinel}: ${error.message}`,
        )
        assert.ok(
          !error.message.includes("gateway.example"),
          `error leaked the host: ${error.message}`,
        )
        return true
      },
    )
  }
})

// Why: rejecting the raw byte is only reasonable because the encoded form
// still works. Every delimiter class has a percent-encoded spelling that is
// unambiguous in log text, and each must be accepted and preserved exactly -
// re-encoding or normalizing here would change the request URL.
test("accepts percent-encoded delimiters unchanged", () => {
  for (const value of [
    "https://gateway.example/tenant/APOS%27ENC",
    "https://gateway.example/tenant/QUOTE%22ENC",
    "https://gateway.example/tenant/TICK%60ENC",
    "https://gateway.example/tenant/LT%3CENC",
    "https://gateway.example/tenant/GT%3EENC",
    "https://gateway.example/tenant/SPACE%20ENC",
    "https://gateway.example/tenant/TAB%09ENC",
    "https://gateway.example/tenant/DEL%7FENC",
  ]) {
    assert.equal(normalizeCopilotBaseUrl(value), value)
    assert.equal(normalizeCopilotBaseUrl(`  ${value}  `), value)
  }
})

// Why: surrounding whitespace is a typo, not an ambiguity - it is trimmed
// first, exactly as for every other config value. Only whitespace inside the
// value can hide where the URL ends.
test("still trims surrounding whitespace before the delimiter check", () => {
  assert.equal(
    normalizeCopilotBaseUrl("\t  https://gateway.example/tenant/v1  \n"),
    "https://gateway.example/tenant/v1",
  )
})

// Why: this is the decision in one test. The raw apostrophe form must never
// reach policy registration, because once it is in a log line no scrubber can
// recover the tail - the scan ends at the quote. The encoded form is accepted,
// registers normally, and is redacted end to end.
test("rejects the apostrophe form but protects its encoded equivalent", () => {
  const rawHost = "delimiter-raw.test.invalid"
  const encodedHost = "delimiter-encoded.test.invalid"

  // 1. Rejected before anything could register a policy from it.
  assert.throws(
    () =>
      normalizeCopilotBaseUrl(
        `https://${rawHost}/tenant/RAW'APOS_SENTINEL`,
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /Invalid copilotBaseUrl/)
      assert.ok(!error.message.includes("APOS_SENTINEL"))
      assert.ok(!error.message.includes(rawHost))
      return true
    },
  )

  // 2. The encoded equivalent is accepted verbatim...
  const encoded = `https://${encodedHost}/tenant/ENC%27APOS_SENTINEL`
  assert.equal(normalizeCopilotBaseUrl(encoded), encoded)

  // ...registers as a policy, and is redacted whole in rendered log text.
  registerSensitiveOrigin(encoded)
  const scrubbed = scrubSensitiveUrls(`{ url: '${encoded}/models' }`)

  assert.ok(
    !scrubbed.includes("APOS_SENTINEL"),
    `encoded form leaked its tail: ${scrubbed}`,
  )
  assert.ok(scrubbed.includes(`https://${encodedHost}[redacted]`), scrubbed)
})

// Why: ordinary URL punctuation is not a delimiter problem - a query value
// may legitimately be, or end with, `.` `,` `)` `]` `}` or `!`. These stay
// accepted and byte-for-byte, which is what makes the punctuation-tail tests
// in redact.test.ts cover real supported config. Narrowing validation to
// dodge that redaction problem would break working gateways instead.
test("accepts ordinary url punctuation unchanged", () => {
  for (const value of [
    "https://gateway.example/?token=!!!",
    "https://gateway.example/tenant/v1.",
    "https://gateway.example/?q=(v1)",
    "https://gateway.example/?a=[v1]",
    "https://gateway.example/?a={v1}",
    "https://gateway.example/?a=v1;b=v2",
  ]) {
    assert.equal(normalizeCopilotBaseUrl(value), value)
  }
})

// Why: empty is the documented way to turn the key check off, so a blank
// spelling disables it rather than failing startup. Any visible ASCII is allowed.
test("an absent or blank apiKey disables the key check", () => {
  assert.equal(normalizeApiKey(undefined), undefined)
  assert.equal(normalizeApiKey(""), "")
  assert.equal(normalizeApiKey("   "), "")
  assert.equal(normalizeApiKey("  relay-fixture-key-0001  "), "relay-fixture-key-0001")
  assert.equal(normalizeApiKey("sixteen-chars-ok"), "sixteen-chars-ok")
  assert.equal(normalizeApiKey("!#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"), "!#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")
})

// Why: the key travels in an HTTP header, and every logged copy of it is
// redacted as text. The message is fixed: a value typed under the wrong key can
// be a credential, so the error never repeats it.
test("rejects a short, spaced, non-ASCII or non-string apiKey without repeating it", () => {
  for (const value of [
    "short-key-15chr",
    "relay fixture key 0001",
    "relay-fixture-key-é0001",
    "relay-fixture-key\t0001",
    "relay-fixture-key\n0001",
    42,
    true,
    null,
  ]) {
    assert.throws(
      () => normalizeApiKey(value),
      { message: "Invalid apiKey: expected empty, or at least 16 visible ASCII characters with no spaces; leave it empty to accept any key" },
      String(value),
    )
  }
})

test("accepts an empty daily budget or an amount above zero", () => {
  for (const value of [undefined, "", "  "]) {
    assert.equal(normalizeDailyBudgetUsd(value), undefined)
  }

  assert.equal(normalizeDailyBudgetUsd("25"), 25)
  assert.equal(normalizeDailyBudgetUsd(" 7.50 "), 7.5)
})

// Why: 0 could mean either no budget or no spending, and the value is never repeated because one
// typed under the wrong key can be a credential.
test("rejects a daily budget that is not an amount above zero, without repeating it", () => {
  for (const value of ["0", "0.00", "-5", "$25", "1e3", "Infinity", "SECRET", "9".repeat(400), true]) {
    assert.throws(
      () => normalizeDailyBudgetUsd(value),
      { message: "Invalid dailyBudgetUsd: expected empty, or an amount above 0 such as 25 or 7.50" },
      String(value),
    )
  }
})

// Why: upstreamProxy takes three forms. Empty connects directly, env reads the proxy
// variables, and a URL names one proxy. The accepted value is the trimmed original, because the
// dispatcher is built from it.
test("accepts an empty, env or URL upstream proxy", () => {
  assert.equal(normalizeUpstreamProxy(undefined), undefined)
  assert.equal(normalizeUpstreamProxy(""), undefined)
  assert.equal(normalizeUpstreamProxy("   "), undefined)
  assert.equal(normalizeUpstreamProxy("env"), "env")
  assert.equal(normalizeUpstreamProxy("  env  "), "env")

  for (const value of [
    "http://proxy.example:3128",
    "https://proxy.example:3128",
    "http://proxy.example",
    "http://proxy.example:3128/",
    "HTTP://Proxy.Example:3128",
    "http://[::1]:3128",
    "http://user:p%40ss@proxy.example:3128",
    "https://user:pass@proxy.example",
  ]) {
    assert.equal(normalizeUpstreamProxy(value), value)
    assert.equal(normalizeUpstreamProxy(`  ${value}  `), value)
  }
})

// Why: each rejected form would otherwise fail later and less clearly. A bare host or a
// scheme other than http(s) is not a proxy undici's ProxyAgent can use. A path, query or fragment
// makes it throw "invalid url" when the relay starts. A user name without a password sends no
// credentials at all. A malformed percent-escape makes it throw "URI malformed".
test("rejects proxy URLs undici cannot use as written", () => {
  const cases: Array<[string, RegExp]> = [
    ["ENV", /expected empty, env, or an absolute http\(s\) proxy URL/],
    ["socks5://proxy.example:1080", /expected empty, env, or an absolute http\(s\) proxy URL/],
    ["ftp://proxy.example", /expected empty, env/],
    ["proxy.example:3128", /expected empty, env/],
    ["http:proxy.example:3128", /expected empty, env/],
    ["http://", /expected empty, env/],
    ["http://proxy.example:3128/path", /takes no path, query or fragment/],
    ["http://proxy.example:3128/?q=1", /takes no path, query or fragment/],
    ["http://proxy.example:3128/#fragment", /takes no path, query or fragment/],
    ["http://user@proxy.example:3128", /need both a username and a password/],
    ["http://:pass@proxy.example:3128", /need both a username and a password/],
    ["http://user:pa%ZZss@proxy.example:3128", /need both a username and a password/],
  ]

  for (const [value, message] of cases) {
    assert.throws(() => normalizeUpstreamProxy(value), message, value)
  }
})

// Why: a proxy URL can carry a password. The error reaches the terminal, and a failed hot
// reload writes it to the log, so it names the key and the rule, never the value.
test("never echoes a rejected upstream proxy in the error", () => {
  for (const value of [
    "socks5://SECRET_USER:SECRET_PASS@SECRET_HOST:1080",
    "http://SECRET_USER:SECRET_PASS@proxy.example:3128/SECRET_PATH",
    "http://SECRET_USER@SECRET_HOST:3128",
    "http://SECRET_USER:SECRET%ZZ@SECRET_HOST:3128",
    "not a url SECRET_VALUE",
  ]) {
    assert.throws(
      () => normalizeUpstreamProxy(value),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /^Invalid upstreamProxy:/)
        assert.ok(!error.message.includes("SECRET"), `error leaked part of ${value}: ${error.message}`)
        return true
      },
    )
  }
})

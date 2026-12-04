import assert from "node:assert/strict"
import test from "node:test"
import { stripVTControlCharacters } from "node:util"

import {
  renderSelectionGuide,
  renderModelRows,
  searchModels,
  type ListedModel,
} from "../../src/lib/model-listing"
import { registerLogSecret } from "../../src/lib/log"
import { displayWidth } from "../../src/lib/terminal"

// The relevant part of a live catalog: the display names come from Copilot.
const catalog: ListedModel[] = [
  { id: "claude-opus-5.5", name: "Claude Opus 5.5" },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
  { id: "gpt-5.6-sol-fast", name: "GPT-5.6 Sol Fast (Internal only)" },
  { id: "gpt-6-astra", name: "GPT-6 Astra" },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  { id: "text-embedding-ada-002", unusable: "Not a chat model" },
]

const ids = (models: ListedModel[]) => models.map((model) => model.id)

test("search matches IDs and display names, ignoring case, spaces and punctuation", () => {
  const cases: Array<[search: string, expected: string[]]> = [
    ["sol fast", ["gpt-5.6-sol-fast"]],
    ["GPT 6.1", ["gpt-6.1-sol"]],
    ["gpt6", ["gpt-6-astra", "gpt-6.1-sol"]],
    ["internal", ["gpt-5.6-sol-fast"]],
    ["opus", ["claude-opus-5.5"]],
  ]

  for (const [search, expected] of cases) {
    const result = searchModels(catalog, search)

    assert.equal(result.found, true, search)
    assert.deepEqual(ids(result.models), expected, search)
  }
})

// The catalog has no gpt-6 fast model; the closest IDs show what it does have.
test("a search with no match suggests the IDs sharing its longest start and its longest end", () => {
  const result = searchModels(catalog, "gpt6-fast")

  assert.equal(result.found, false)
  assert.deepEqual(ids(result.models), ["gpt-5.6-sol-fast", "gpt-6-astra", "gpt-6.1-sol"])
  assert.equal(result.chosen, undefined)
  assert.deepEqual(searchModels(catalog, "unrelated-word").models, [])
})

test("a specific model is suggested only for an exact ID or the one usable match", () => {
  assert.equal(searchModels(catalog, "sol fast").chosen?.id, "gpt-5.6-sol-fast")
  // gpt-5.6-sol-fast also contains the search, but the exact ID wins.
  assert.equal(searchModels(catalog, "GPT-5.6-SOL").chosen?.id, "gpt-5.6-sol")
  assert.equal(searchModels(catalog, "gpt6").chosen, undefined)
  assert.equal(searchModels(catalog, "ada").chosen, undefined)
})

test("the listing is a table of exact IDs, names, costs, context windows and notes", () => {
  assert.deepEqual(renderModelRows([
    { id: "bare-model", chat: true },
    { id: "gpt-6-astra", name: "GPT-6 Astra", chat: true, contextWindow: 1_050_000 },
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", chat: true, contextWindow: 200_000 },
    { id: "text-embedding-ada-002", chat: false, unusable: "Not a chat model" },
  ], false, true), [
    "  MODEL                   NAME               COST    CONTEXT  NOTE",
    "  bare-model                                    –          –",
    "  gpt-6-astra             GPT-6 Astra           –  1.1M [1m]",
    "  claude-sonnet-5.5       Claude Sonnet 5.5     –       200K",
    "  text-embedding-ada-002                        –          –  ! not a chat model",
    "",
    "! marks a model that cannot be selected.",
  ])
})

test("the listing shows each model's cost and its selection order and default", () => {
  assert.deepEqual(renderModelRows([
    { id: "claude-opus-5.5", name: "Claude Opus 5.5", chat: true, contextWindow: 1_000_000, price: { input: 4, output: 20 }, selected: 2 },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", chat: true, contextWindow: 1_050_000, price: { input: 8, output: 40 }, selected: 1 },
    { id: "gpt-4.1", name: "GPT-4.1", chat: true, contextWindow: 128_000, price: { input: 0, output: 0 } },
    { id: "grok-4.7", name: "Grok 4.7", chat: true, multiplier: 0.33 },
    { id: "bare-model", chat: true },
  ], false, true), [
    "  MODEL            NAME               COST    CONTEXT  SELECTED",
    "  claude-opus-5.5  Claude Opus 5.5  $4/$20    1M [1m]  ◀ 2 selected",
    "  gpt-6.2-astra    GPT-6.2 Astra    $8/$40  1.1M [1m]  ◀ 1 default",
    "  gpt-4.1          GPT-4.1           $0/$0       128K",
    "  grok-4.7         Grok 4.7          0.33×          –",
    "  bare-model                             –          –",
  ])
})

test("NAME shows every name whole or is left out; an ID is never cut", () => {
  const longId = "x".repeat(70)
  const withLongId = renderModelRows([
    { id: longId, name: "Long", chat: true },
    { id: "short", name: "Short", chat: true },
  ], false, true)

  // A 70-column ID leaves no room for NAME, so the column is left out rather than cut.
  assert.ok(withLongId[0].startsWith("  MODEL "))
  assert.ok(!withLongId[0].includes("NAME"))
  assert.match(withLongId[1], new RegExp(`^ {2}${longId} +– +–$`))

  const withLongName = renderModelRows([
    { id: "short", name: "A display name far longer than any eighty-column line could show beside it", chat: true },
  ], false, true)
  assert.ok(!withLongName[0].includes("NAME"))
  assert.ok(!withLongName.some((line) => line.includes("…")), "no name is shown cut")
})

test("NAME is left out when Opus names would lose what tells them apart", () => {
  const lines = renderModelRows([
    { id: "claude-opus-5.5", name: "Claude Opus 5.5", chat: true, contextWindow: 200_000, price: { input: 5, output: 25 }, selected: 2 },
    { id: "claude-opus-5.5-1m", name: "Claude Opus 5.5 (1M)", chat: true, contextWindow: 1_000_000, price: { input: 10, output: 37.5 }, unusable: "Protocol policy conflict" },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", chat: true, contextWindow: 400_000, price: { input: 1.25, output: 10 }, selected: 1 },
  ], false, true)

  for (const line of lines) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
    assert.ok(!line.includes("…"), `cut cell: ${line}`)
  }

  assert.equal(lines[0], "  MODEL                    COST  CONTEXT  NOTE")
  assert.equal(lines[2], "  claude-opus-5.5-1m  $10/$37.5  1M [1m]  ! protocol policy conflict")
})

test("selection positions and marks share the last column, so a listing with both fits 80 columns", () => {
  const lines = renderModelRows([
    { id: "claude-opus-5.5", name: "Claude Opus 5.5", chat: true, contextWindow: 1_000_000, price: { input: 4, output: 20 }, selected: 2 },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", chat: true, contextWindow: 1_050_000, price: { input: 8, output: 40 }, selected: 1 },
    { id: "text-embedding-ada-002", name: "Embedding V2 Ada", chat: false, unusable: "Not a chat model" },
  ], false, true)

  for (const line of lines) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
  }

  // Whole, the names would need 82 columns here, so NAME is left out rather than cut.
  assert.equal(lines[0], "  MODEL                     COST    CONTEXT  NOTE")
  assert.equal(lines[1], "  claude-opus-5.5         $4/$20    1M [1m]  ◀ 2 selected")
  assert.equal(lines[3], "  text-embedding-ada-002       –          –  ! not a chat model")
  // A configured ID that cannot be used shows its selection position and its mark.
  assert.match(renderModelRows([{ id: "ada", chat: false, unusable: "Not a chat model", selected: 1 }], false, true)[1], /◀ 1 default {2}! not a chat model$/)
})

// Costs of every width, a multiplier, missing values, and a configured model that cannot be used.
const mixedListing: ListedModel[] = [
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", chat: true, contextWindow: 200_000, price: { input: 5, output: 25 }, selected: 2 },
  { id: "claude-opus-5.5-1m", name: "Claude Opus 5.5 (1M)", chat: true, contextWindow: 1_000_000, price: { input: 10, output: 37.5 }, unusable: "Protocol policy conflict" },
  { id: "gpt-5-mini", name: "GPT-5 mini", chat: true, multiplier: 0.33 },
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", chat: true, contextWindow: 400_000, price: { input: 1.25, output: 10 } },
  { id: "text-embedding-ada-002", name: "Embedding V2 Ada", chat: false, unusable: "Not a chat model", selected: 1 },
  { id: "bare-model", chat: true },
]

test("without Unicode the listing prints only ASCII, with COST right-aligned like the other numbers", () => {
  const lines = renderModelRows(mixedListing, false, false)

  assert.deepEqual(lines, [
    "  MODEL                        COST  CONTEXT  NOTE",
    "  claude-opus-5.5            $5/$25     200K  < 2 selected",
    "  claude-opus-5.5-1m      $10/$37.5  1M [1m]  ! protocol policy conflict",
    "  gpt-5-mini                  0.33x        -",
    "  gpt-6.2-astra           $1.25/$10     400K",
    "  text-embedding-ada-002          -        -  < 1 default  ! not a chat model",
    "  bare-model                      -        -",
    "",
    "! marks a model that cannot be selected.",
  ])

  for (const line of lines) {
    assert.match(line, /^[\x20-\x7e]*$/, line)
  }
})

test("with Unicode the same listing marks selection positions, multipliers and missing values with symbols", () => {
  const lines = renderModelRows(mixedListing, false, true)

  assert.equal(lines[1], "  claude-opus-5.5            $5/$25     200K  ◀ 2 selected")
  assert.equal(lines[3], "  gpt-5-mini                  0.33×        –")
  assert.equal(lines[5], "  text-embedding-ada-002          –        –  ◀ 1 default  ! not a chat model")
})

test("a note too wide for its row prints whole on its own line under the row, its ID whole", () => {
  for (const unicode of [true, false]) {
    const lines = renderModelRows([
      { id: "claude-opus-5.5-1m", name: "Claude Opus 5.5 (1M)", chat: true, contextWindow: 1_000_000, price: { input: 10, output: 37.5 }, unusable: "Protocol policy conflict", selected: 2 },
      { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", chat: true, contextWindow: 400_000, price: { input: 1.25, output: 10 }, selected: 1 },
      { id: "text-embedding-ada-002", name: "Embedding V2 Ada", chat: false, unusable: "Not a chat model" },
    ], false, unicode)
    const pointer = unicode ? "◀" : "<"
    const dash = unicode ? "–" : "-"

    for (const line of lines) {
      assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
    }

    assert.deepEqual(lines.slice(0, 5), [
      "  MODEL                        COST  CONTEXT  NOTE",
      "  claude-opus-5.5-1m      $10/$37.5  1M [1m]",
      `    ${pointer} 2 selected  ! protocol policy conflict`,
      `  gpt-6.2-astra           $1.25/$10     400K  ${pointer} 1 default`,
      `  text-embedding-ada-002          ${dash}        ${dash}  ! not a chat model`,
    ])
  }
})

test("beside a 52-column ID, a configured model keeps its whole selection position and mark, and ASCII has no ellipsis", () => {
  const longId = `claude-opus-${"z".repeat(40)}`
  const lines = renderModelRows([
    { id: longId, chat: true, contextWindow: 1_000_000, price: { input: 10, output: 37.5 }, unusable: "Protocol policy conflict", selected: 2 },
    { id: "text-embedding-ada-002", chat: false, unusable: "Not a chat model" },
  ], false, false)

  assert.equal(longId.length, 52)
  assert.ok(lines.includes(`  ${longId}  $10/$37.5  1M [1m]`), lines.join("\n"))
  assert.ok(lines.includes("    < 2 selected  ! protocol policy conflict"), lines.join("\n"))
  assert.ok(lines.includes("    ! not a chat model"), lines.join("\n"))
  for (const line of lines) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)} columns: ${line}`)
    assert.match(line, /^[\x20-\x7e]*$/, line)
  }
})

test("selection guidance reports unavailable picks and points to the selector", () => {
  assert.deepEqual(renderSelectionGuide(["missing", "ada"], [{ id: "ada", unusable: "Not a chat model" }]), [
    "Warning: missing is not advertised by upstream.",
    "Warning: ada cannot be selected (not a chat model).",
    "Choose models and their default with copilot-relay models select.",
  ])
})

const priced: ListedModel[] = [
  { id: "gpt-4o", name: "GPT-4o", chat: true, price: { input: 0, output: 0 } },
  { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", chat: true, price: { input: 0.1, output: 0.5 } },
  { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", chat: true, price: { input: 2, output: 10 } },
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", chat: true, price: { input: 4, output: 20 }, selected: 2 },
  { id: "gpt-6-astra", name: "GPT-6 Astra", chat: true, price: { input: 10, output: 50 } },
  { id: "grok-4.7", name: "Grok 4.7", chat: true, multiplier: 1 },
]

const costShade = (line: string): string | undefined => /\u001b\[([\d;]+)m\$/.exec(line)?.[1]

test("COST is colored by output price from green to red, a log scale with free at the green end", () => {
  const lines = renderModelRows(priced, 8, true)
  const shade = (id: string) => costShade(lines.find((line) => stripVTControlCharacters(line).includes(` ${id} `))!)

  assert.equal(shade("gpt-4o"), "38;5;28")
  assert.equal(shade("claude-haiku-5.5"), "38;5;28")
  // $10 is amber, $20 orange and $50 red, so a mid, a dear and the dearest price read apart.
  assert.equal(shade("claude-sonnet-5.5"), "38;5;130")
  assert.equal(shade("claude-opus-5.5"), "38;5;166")
  assert.equal(shade("gpt-6-astra"), "38;5;160")
  // A multiplier is another unit, so it is not placed on the dollar scale.
  assert.doesNotMatch(lines.find((line) => line.includes("grok-4.7"))!, /\u001b\[[\d;]+m1/)
})

test("COST falls back to three bands on 16 colors and is plain with color off", () => {
  const sixteen = renderModelRows(priced, true, true)

  assert.deepEqual(
    ["gpt-4o", "claude-sonnet-5.5", "gpt-6-astra"].map((id) => costShade(sixteen.find((line) => stripVTControlCharacters(line).includes(` ${id} `))!)),
    ["32", "33", "31"],
  )
  assert.deepEqual(sixteen.map((line) => stripVTControlCharacters(line)), renderModelRows(priced, false, true))
  assert.ok(renderModelRows(priced, false, true).every((line) => !line.includes("\u001b")))
})

test("green identifies the selected ID and its position, not a duplicate name or price", () => {
  const models: ListedModel[] = [
    { id: "alpha", name: "alpha", price: { input: 5, output: 10 }, selected: 1 },
    { id: "beta", price: { input: 0, output: 0 } },
  ]
  const colored = renderModelRows(models, true, true)
  assert.deepEqual(colored.map(stripVTControlCharacters), renderModelRows(models, false, true))
  assert.match(colored[0], /^ {2}\u001b\[1mMODEL\u001b\[22m/)
  assert.match(colored[1], /^ {2}\u001b\[32malpha\u001b\[0m +\u001b\[90malpha\u001b\[0m +\u001b\[31m\$5\/\$10\u001b\[0m +– +\u001b\[32m◀ 1 default\u001b\[0m$/)
  assert.match(colored[2], /^ {2}beta +\u001b\[32m\$0\/\$0\u001b\[0m +–$/)
})

test("selection notes beneath a long ID retain selection or warning tones", () => {
  const models = [{ id: "z".repeat(65), selected: 2 }, { id: "y", unusable: "Policy conflict" }]
  const colored = renderModelRows(models, true, false)
  assert.deepEqual(colored.map(stripVTControlCharacters), renderModelRows(models, false, false))
  assert.ok(colored.includes("    \u001b[32m< 2 selected\u001b[0m"))
  assert.ok(colored.includes("    \u001b[33m! policy conflict\u001b[0m"))
})

test("selector guidance scrubs warnings before styling and sets the command apart from its hint", () => {
  const selected = ["\u001b[35mmissing\u202e"]
  const lines = renderSelectionGuide(selected, [], true)
  assert.deepEqual(lines, [
    "\u001b[33mWarning: missing is not advertised by upstream.\u001b[0m",
    "\u001b[3mChoose models and their default with \u001b[23m\u001b[1mcopilot-relay models select\u001b[22m.",
  ])
  assert.deepEqual(lines.map(stripVTControlCharacters), renderSelectionGuide(selected, []))
})

test("a selected but unusable model keeps a green selection and a separate yellow warning", () => {
  for (const id of ["alpha", "a".repeat(60)]) {
    const models = [{ id, selected: 1, unusable: "Policy\u001b[35m conflict\u202e" }]
    const colored = renderModelRows(models, true, true)
    assert.deepEqual(colored.map(stripVTControlCharacters), renderModelRows(models, false, true))
    assert.ok(colored.some((line) => line.endsWith("\u001b[32m◀ 1 default\u001b[0m  \u001b[33m! policy conflict\u001b[0m")))
  }
})

test("styling never restores a secret crossing the selection and warning runs", () => {
  const secret = "selected  ! private reason"
  registerLogSecret(secret)
  const models = [{ id: "alpha", selected: 2, unusable: "Private reason" }]
  for (const color of [false, true]) {
    const line = stripVTControlCharacters(renderModelRows(models, color, true)[1])
    assert.match(line, /^ {2}alpha +– +– +◀ 2 \[redacted\]$/)
    assert.ok(!line.includes(secret))
  }
})

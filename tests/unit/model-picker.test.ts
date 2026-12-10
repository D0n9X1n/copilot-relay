import assert from "node:assert/strict"
import test from "node:test"
import { stripVTControlCharacters } from "node:util"

import { ModelPicker } from "../../src/lib/model-picker"
import { displayWidth } from "../../src/lib/terminal"

const catalog = [
  { id: "alpha", name: "Twins", price: { input: 1, output: 4 }, contextWindow: 200_000 },
  { id: "beta", name: "Twins" },
  { id: "gamma", name: "Friendly Gamma" },
]

test("selected rows show their saved order even when catalog and filter orders differ", () => {
  const picker = new ModelPicker(catalog, ["gamma", "alpha", "beta"])
  const lines = picker.lines(80, 24, true).join("\n")
  assert.match(lines, /\[x\] #1 \[default\] Friendly Gamma/)
  assert.match(lines, /\[x\] #2 Twins \(alpha\)/)
  assert.match(lines, /\[x\] #3 Twins \(beta\)/)
  picker.key("/", "/")
  for (const char of "Twins") {
    picker.key(char, char)
  }

  const filtered = picker.lines(80, 24, true).join("\n")
  assert.match(filtered, /\[x\] #2 Twins \(alpha\)/)
  assert.match(filtered, /\[x\] #3 Twins \(beta\)/)
  assert.doesNotMatch(filtered, /#1/)
})

test("toggling and promoting renumber selections without numbering unchecked rows", () => {
  const picker = new ModelPicker(catalog, ["alpha", "beta", "gamma"])
  picker.key("down")
  picker.key("space")
  let lines = picker.lines(80, 24, false).join("\n")
  assert.match(lines, /> \[ \] Twins \(beta\)/)
  assert.match(lines, /\[x\] #2 Friendly Gamma/)
  picker.key("space")
  assert.match(picker.lines(80, 24, false).join("\n"), /\[x\] #3 Twins \(beta\)/)
  picker.key("d", "d")
  lines = picker.lines(80, 24, false).join("\n")
  assert.match(lines, /> \[x\] #1 \[default\] Twins \(beta\)/)
  assert.match(lines, /\[x\] #2 Twins \(alpha\)/)
  assert.match(lines, /\[x\] #3 Friendly Gamma/)
  assert.deepEqual(picker.key("return"), ["beta", "alpha", "gamma"])
})

test("removing the default leaves numbered choices without a default badge", () => {
  const picker = new ModelPicker(catalog, ["alpha", "beta", "gamma"])
  picker.key("space")
  const lines = picker.lines(80, 24, true).join("\n")
  assert.match(lines, /\[x\] #1 Twins \(beta\)/)
  assert.match(lines, /\[x\] #2 Friendly Gamma/)
  assert.doesNotMatch(lines, /\[default\]/)
  picker.key("return")
  const choices = picker.lines(80, 24, true).join("\n")
  assert.match(choices, /Choose the default/)
  assert.match(choices, /\[x\] #2 Friendly Gamma/)
  picker.key("down")
  assert.deepEqual(picker.key("return"), ["gamma", "beta"])
})

test("two-digit order markers preserve clipping and color-independent focus", () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ id: `model-${i}`, name: `界😀 long model ${i}` }))
  const picker = new ModelPicker(rows, rows.slice(0, 10).map((row) => row.id))
  const all = picker.lines(120, 40, true).join("\n")
  assert.match(all, /\[x\] #10 界😀 long model 9/)
  assert.match(all, /\[ \] 界😀 long model 10/)
  for (const width of [18, 24, 36, 40, 80, 120]) {
    for (const unicode of [false, true]) {
      const plain = picker.lines(width, 40, unicode, false)
      const color = picker.lines(width, 40, unicode, true)
      assert.deepEqual(color.map(stripVTControlCharacters), plain)
      assert.ok(plain.every((line) => displayWidth(line) <= width))
      assert.match(color[2], /^> \u001b\[32m\[x\] #1/)
    }
  }
})

test("picks survive filtering and back; removing the default asks for its ordered replacement", () => {
  const picker = new ModelPicker(catalog, ["alpha", "beta"])
  const initial = picker.lines(36, 12, false)
  assert.ok(initial.some((line) => line.includes("Twins (alpha)")))
  assert.match(initial.join("\n"), /Cost: \$1\/\$4/)
  assert.match(initial.join("\n"), /Context: 200K/)
  assert.ok(initial.every((line) => displayWidth(line) <= 36))

  picker.key("space")
  picker.key("/", "/")
  for (const char of "gamma") {
    picker.key(char, char)
  }

  picker.key("return")
  picker.key("space")
  picker.key("return")
  assert.match(picker.lines(80, 24, true).join("\n"), /Choose the default/)
  picker.key("down")
  assert.deepEqual(picker.key("return"), ["gamma", "beta"])
  picker.back()
  assert.match(picker.lines(80, 24, true).join("\n"), /Friendly Gamma/)
  assert.deepEqual(picker.key("return"), ["gamma", "beta"])
})

test("reselecting a removed default still requires a choice among multiple picks", () => {
  const picker = new ModelPicker(catalog, ["alpha", "beta"])
  picker.key("space")
  picker.key("space")
  assert.equal(picker.key("return"), undefined)
  assert.match(picker.lines(80, 24, true).join("\n"), /Choose the default/)
  assert.deepEqual(picker.key("return"), ["beta", "alpha"])
  picker.back()
  picker.key("space")
  picker.key("down")
  picker.key("space")
  assert.equal(picker.key("return"), undefined)
  assert.match(picker.lines(80, 24, false).join("\n"), /at least one/i)
})

test("the focused cost and context both remain readable in a narrow terminal", () => {
  const picker = new ModelPicker(catalog, ["alpha"])
  const lines = picker.lines(18, 12, false)
  assert.ok(lines.includes("Cost: $1/$4"))
  assert.ok(lines.includes("Context: 200K"))
  assert.ok(lines.every((line) => displayWidth(line) <= 18))
})

test("d promotes a checked model without dropping the other picks or losing their relative order", () => {
  const picker = new ModelPicker(catalog, ["alpha", "gamma", "beta"])
  picker.key("down")
  assert.match(picker.lines(80, 24, false).join("\n"), /d: make default/)
  picker.key("d", "d")
  assert.match(picker.lines(80, 24, false).join("\n"), /^> .*\[default\].*Twins \(beta\)/m)
  assert.deepEqual(picker.key("return"), ["beta", "alpha", "gamma"])
})

test("checked rows are green after clipping; focus alone is not a selection", () => {
  const picker = new ModelPicker([{ id: "alpha", name: "\u001b[31m界😀".repeat(16) }, { id: "beta" }], ["alpha"])
  picker.key("down")
  for (const unicode of [false, true]) {
    const plain = picker.lines(40, 14, unicode, false)
    const colored = picker.lines(40, 14, unicode, true)
    assert.deepEqual(colored.map(stripVTControlCharacters), plain)
    assert.ok(plain.every((line) => displayWidth(line) <= 40 && !line.includes("\u001b")))
    assert.ok(plain.length < 14)
    assert.equal(colored[0], "\u001b[1mSelect models\u001b[22m")
    assert.ok(colored.includes(`  \u001b[32m[x] #${1} [default] ${"界😀".repeat(5)}${unicode ? "…" : ">"}\u001b[0m`), colored[2])
    assert.ok(colored.includes("> [ ] beta"))
    assert.ok(colored.includes("\u001b[3m/: filter  Enter: review\u001b[23m"))
    assert.doesNotMatch(colored.join(""), /\u001b\[31m/)
  }

  picker.key("up")
  picker.key("space")
  picker.key("return")
  assert.ok(picker.lines(80, 24, true, true).includes("\u001b[33mSelect at least one model.\u001b[0m"))
})

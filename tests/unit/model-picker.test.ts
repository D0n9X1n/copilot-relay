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
    assert.ok(colored.includes(`  \u001b[32m[x] [default] ${"界😀".repeat(5)}界${unicode ? "…" : ">"}\u001b[0m`), colored[2])
    assert.ok(colored.includes("> [ ] beta"))
    assert.ok(colored.includes("\u001b[3m/: filter  Enter: review\u001b[23m"))
    assert.doesNotMatch(colored.join(""), /\u001b\[31m/)
  }

  picker.key("up")
  picker.key("space")
  picker.key("return")
  assert.ok(picker.lines(80, 24, true, true).includes("\u001b[33mSelect at least one model.\u001b[0m"))
})

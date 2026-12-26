// The relay's own token counter must agree with gpt-tokenizer, the dev dependency its tables come from.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"

import { isEncoding, loadTokenCounter, type Encoding } from "../../src/lib/bpe"
import { getTokenCount } from "../../src/lib/tokenizer"

const root = new URL("../../", import.meta.url)
const encodings: Array<Encoding> = ["o200k_base", "cl100k_base", "p50k_base", "p50k_edit", "r50k_base"]
const byteOrderMark = "\ufeff"

// Code, prose and Chinese text from this repository.
const readRepositoryTexts = async (): Promise<Array<string>> => {
  const texts: Array<string> = []
  for (const directory of ["src/claude/", "src/copilot/", "src/lib/", "wiki/"]) {
    for (const file of await fs.readdir(new URL(directory, root))) {
      texts.push(await fs.readFile(new URL(directory + file, root), "utf8"))
    }
  }

  return texts
}

// Random text from one or two scripts, the same on every run. Includes control characters, emoji
// and lone surrogates.
const randomTexts = (): Array<string> => {
  const ranges = [
    [0x20, 0x7e], [0x09, 0x20], [0x00, 0x2ff], [0x600, 0x6ff], [0x3040, 0x30ff],
    [0x4e00, 0x9fff], [0xac00, 0xd7a3], [0xd800, 0xdfff], [0x1f300, 0x1faff],
  ]
  let seed = 7
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
    return (seed >> 8) % limit
  }

  return Array.from({ length: 5000 }, (_, index) => {
    const characters = Array.from({ length: 1 + random(60) }, () => {
      const [first, last] = ranges[random(3) === 0 ? random(ranges.length) : index % ranges.length]
      return String.fromCodePoint(first + random(last - first + 1))
    })
    return characters.join("")
  })
}

const repeatedTexts = ["a", "A", "ab", "=", " ", "\n", "\t ", "你", "😀"].flatMap((text) =>
  [1, 2, 3, 17, 999].map((times) => text.repeat(times)))

for (const encoding of encodings) {
  test(`${encoding} counts equal gpt-tokenizer's`, async () => {
    const { encode } = await import(`gpt-tokenizer/encoding/${encoding}`) as { encode: (text: string, options: object) => Array<number> }
    const countTokens = await loadTokenCounter(encoding)

    for (const text of ["", ...(await readRepositoryTexts()), ...randomTexts(), ...repeatedTexts]) {
      // The library drops a byte order mark when it looks a token up, so it splits that token in two.
      const compared = text.replaceAll(byteOrderMark, "")
      const expected = encode(compared, { disallowedSpecial: new Set() }).length
      assert.equal(countTokens(compared), expected, JSON.stringify(compared.slice(0, 80)))
    }
  })
}

test("a byte order mark is the one token its encoding has for it", async () => {
  const countTokens = await loadTokenCounter("o200k_base")
  assert.equal(countTokens(byteOrderMark), 1)
})

// Rescanning every pair after each merge would take minutes here; the limit leaves room for a slow
// CI machine.
test("a long run without a break does not stall the relay", async () => {
  const countTokens = await loadTokenCounter("o200k_base")
  const started = performance.now()
  assert.ok(countTokens("a".repeat(200_000)) > 0)
  assert.ok(performance.now() - started < 5000)
})

test("only the names of known encodings are encodings", () => {
  assert.ok(encodings.every(isEncoding))
  assert.ok(!isEncoding("unknown"))
  assert.ok(!isEncoding("__proto__"))
})

for (const tokenizer of encodings) {
  test(`text that spells a special token is counted as text by ${tokenizer}`, async () => {
    const count = async (content: string) =>
      (await getTokenCount({ model: "m", messages: [{ role: "user", content }] } as never, { id: "m", capabilities: { tokenizer } })).input
    const plain = await count("Explain this: ")

    for (const special of ["<|endoftext|>", "<|fim_prefix|>", "<|im_start|>"]) {
      const added = await count(`Explain this: ${special}`) - plain
      // A special token read as one would add 1.
      assert.ok(added > 1 && added < 15, `${special} added ${added}`)
    }
  })
}

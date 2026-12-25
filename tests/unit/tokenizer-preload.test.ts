import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"

import { getTokenCount, loadedTokenizers, preloadTokenizers } from "../../src/lib/tokenizer"

// node --test runs this file in a process of its own, so nothing has loaded cl100k_base before the
// preload below.

// Why: the first count_tokens request loaded its tokenizer and built the encoder while Claude Code
// waited. Startup now loads every encoding count_tokens can select.
test("startup loads o200k_base and each supported reported tokenizer", async () => {
  await preloadTokenizers(["cl100k_base", undefined, "not-a-tokenizer", "o200k_base", "cl100k_base"])

  const loaded = loadedTokenizers()
  assert.ok(loaded.includes("o200k_base"))
  assert.ok(loaded.includes("cl100k_base"))
  assert.ok(!loaded.includes("not-a-tokenizer"))
})

// Unselected catalog entries do not need an encoder at startup.
test("startup preloads tokenizers only for the selected upstream IDs", async () => {
  const source = await fs.readFile(new URL("../../src/start.ts", import.meta.url), "utf8")
  const preloads = source.match(/preloadTokenizers\(([^\n]*)\)/g) ?? []

  assert.deepEqual(preloads, ["preloadTokenizers(getUpstreamModelIds().map((id) => getCachedCopilotModel(config, id)?.tokenizer))"])
})

for (const tokenizer of ["o200k_base", "cl100k_base", "p50k_base", "p50k_edit", "r50k_base"]) {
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

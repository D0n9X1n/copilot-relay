// Writes the token tables src/lib/bpe.ts reads to tokens/, from the gpt-tokenizer dev dependency.
// npm runs it after every install in this repository; the package ships the result.
import { existsSync } from "node:fs"
import fs from "node:fs/promises"

const output = new URL("../tokens/", import.meta.url)
const library = new URL("../node_modules/gpt-tokenizer/", import.meta.url)

// An install without dev dependencies runs a finished build, so the tables that came with it stay.
if (!existsSync(library)) {
  process.exit()
}

await fs.mkdir(output, { recursive: true })

for (const encoding of ["o200k_base", "cl100k_base", "p50k_base", "r50k_base"]) {
  // The library lists tokens by rank: text, the bytes of a token that is not valid text on its own,
  // or nothing for an unused rank.
  const { default: tokens } = await import(new URL(`esm/bpeRanks/${encoding}.js`, library).href)
  const parts = Array.from(tokens, (token) => {
    const bytes = Buffer.from(token ?? "")
    if (bytes.length > 255) {
      throw new Error(`${encoding} has a token too long for the table's length byte.`)
    }

    return Buffer.concat([Buffer.from([bytes.length]), bytes])
  })

  await fs.writeFile(new URL(`${encoding}.bin`, output), Buffer.concat(parts))
}

// The tables hold the library's data, so its license ships with them.
await fs.copyFile(new URL("LICENSE", library), new URL("LICENSE", output))

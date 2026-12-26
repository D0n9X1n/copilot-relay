import assert from "node:assert/strict"
import test from "node:test"

import { flatText } from "../../src/lib/flat-text"

test("flatText returns the same text, whatever it holds", () => {
  for (const text of ["", "a", "ab", "日本語 🙂", "\uD83D", "\uDE42x", "🙂", "a\u0000b", "x".repeat(100_000)]) {
    assert.equal(flatText(text), text)
    assert.equal(flatText(`${text}${text}`), text + text)
  }
})

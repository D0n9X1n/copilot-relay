import assert from "node:assert/strict"
import test from "node:test"
import { inspect } from "node:util"

import { HTTPError } from "../../src/lib/error"

// An error entry prints the whole HTTPError. Node's own view of a Response adds its url and the
// state of its body stream, which say nothing about the failure.
test("an inspected HTTPError shows the response's status and headers only", () => {
  const response = new Response("{}", { status: 429, headers: { "retry-after": "7" } })
  Object.defineProperty(response, "url", { value: "https://upstream.example/v1/messages" })

  const text = inspect(new HTTPError("refused", response, "slow down"), { compact: true, breakLength: Infinity })

  assert.match(text, /detail: 'slow down'/)
  assert.match(text, /response: Response \{ status: 429, headers: Headers \{ 'retry-after': '7'.* \}, ok: false \}/)
  assert.doesNotMatch(text, /upstream\.example|ReadableStream/)
})

import assert from "node:assert/strict"
import test from "node:test"

import { streamText } from "../../src/lib/event-stream"

const bytes = (text: string) => new TextEncoder().encode(text)
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

test("streamText sends text written in one turn as one chunk, and later text on its own", async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const reader = streamText(async (write) => {
    await write("a")
    await write("é")
    await held
    await write("c")
  }).getReader()

  assert.deepEqual((await reader.read()).value, bytes("aé"))

  release()
  assert.deepEqual((await reader.read()).value, bytes("c"))
  assert.equal((await reader.read()).done, true)
})

test("streamText holds its writer back while the reader does not read", async () => {
  let written = 0
  const text = "x".repeat(10_000)
  const reader = streamText(async (write) => {
    for (let count = 0; count < 100; count++) {
      await write(text)
      written++
    }
  }).getReader()

  await nextTurn()
  await nextTurn()
  assert.ok(written <= 3, `${written} writes went ahead of the reader`)

  let received = 0
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    received += next.value.byteLength
  }

  assert.equal(received, 100 * text.length)
})

test("streamText lets a waiting writer finish once the reader is gone, and drops its text", async () => {
  let finished = false
  const reader = streamText(async (write) => {
    for (let count = 0; count < 10; count++) {
      await write("x".repeat(20_000))
    }

    finished = true
  }).getReader()

  await reader.read()
  await reader.cancel()
  await nextTurn()
  assert.equal(finished, true)
})

test("streamText passes on a failure of its writer after the text already written", async () => {
  const reader = streamText(async (write) => {
    await write("sent")
    throw new Error("writer failed")
  }).getReader()

  assert.deepEqual((await reader.read()).value, bytes("sent"))
  await assert.rejects(reader.read(), /writer failed/)
})

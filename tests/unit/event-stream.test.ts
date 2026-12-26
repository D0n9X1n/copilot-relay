import assert from "node:assert/strict"
import test from "node:test"

import { events, streamText } from "../../src/lib/event-stream"

const bodyOf = (chunks: Uint8Array[]): Response => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) {
      controller.enqueue(chunk)
    }

    controller.close()
  },
}))

const parse = async (chunks: Uint8Array[]) => {
  const parsed = []
  for await (const event of events(bodyOf(chunks))) {
    parsed.push(event)
  }

  return parsed
}

const bytes = (text: string) => new TextEncoder().encode(text)
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

test("events parses the same events wherever the bytes are split", async () => {
  const text = [
    ": a comment\n\n",
    "event: first\r\ndata: {\"text\":\"中文 🚀\"}\r\n\r\n",
    "id: 7\nretry: 5\ndata:one\ndata:   two\n\n",
    "data: old line ends\r\r",
    "a line without a colon\nevent: named only\n\n",
    "data: [DONE]\n\n",
    "data: cut before its blank line",
  ].join("")
  const expected = [
    { event: "first", data: "{\"text\":\"中文 🚀\"}" },
    { data: "one\ntwo" },
    { data: "old line ends" },
    { event: "named only" },
    { data: "[DONE]" },
  ]
  const whole = bytes(text)

  assert.deepEqual(await parse([whole]), expected)
  assert.deepEqual(await parse([...whole].map((byte) => Uint8Array.of(byte))), expected)
  for (let split = 1; split < whole.length; split++) {
    assert.deepEqual(await parse([whole.subarray(0, split), whole.subarray(split)]), expected, `split at ${split}`)
  }
})

test("events yields an event before the next one arrives", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = events(new Response(new ReadableStream<Uint8Array>({
    start(value) {
      controller = value
    },
  })))

  controller.enqueue(bytes("data: 1\n\ndata: 2"))
  assert.deepEqual(await stream.next(), { done: false, value: { data: "1" } })

  controller.enqueue(bytes("\n\n"))
  assert.deepEqual(await stream.next(), { done: false, value: { data: "2" } })

  controller.close()
  assert.equal((await stream.next()).done, true)
})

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

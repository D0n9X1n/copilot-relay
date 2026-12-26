import assert from "node:assert/strict"
import test from "node:test"

import { readSseEvents, type SseEvent } from "../../src/copilot/sse"

const responseOf = (chunks: Array<Uint8Array>, failure?: Error): Response => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) {
      controller.enqueue(chunk)
    }

    if (failure === undefined) {
      controller.close()
    }
  },
  pull(controller) {
    if (failure !== undefined) {
      controller.error(failure)
    }
  },
}))

const collect = async (response: Response): Promise<Array<SseEvent>> => {
  const events: Array<SseEvent> = []
  for await (const event of readSseEvents(response)) {
    events.push(event)
  }

  return events
}

// The same bytes in one chunk, and in chunks of every small size, so each boundary falls everywhere.
const collectAtEverySplit = async (text: string): Promise<Array<SseEvent>> => {
  const bytes = new TextEncoder().encode(text)
  const whole = await collect(responseOf([bytes]))
  for (let size = 1; size <= 7; size++) {
    const chunks: Array<Uint8Array> = []
    for (let start = 0; start < bytes.length; start += size) {
      chunks.push(bytes.slice(start, start + size))
    }

    assert.deepEqual(await collect(responseOf(chunks)), whole, `chunks of ${size}`)
  }

  return whole
}

test("events end at a blank line, whichever line ending is used", async () => {
  for (const end of ["\n", "\r\n", "\r"]) {
    const events = await collectAtEverySplit(`event: a${end}data: {"é":"日本🙂"}${end}${end}data: two${end}${end}`)
    assert.deepEqual(events, [{ event: "a", data: "{\"é\":\"日本🙂\"}" }, { data: "two" }])
  }
})

test("several data lines join with a newline, and the space after the colon is optional", async () => {
  assert.deepEqual(await collectAtEverySplit("data:one\ndata:   two\n\n"), [{ data: "one\ntwo" }])
})

test("comments, unknown fields and lines without a colon add nothing", async () => {
  assert.deepEqual(await collectAtEverySplit(": ping\n\nid: 7\nretry: 5\nnonsense\ndatax: no\ndata: yes\n\n\n\n"), [{ data: "yes" }])
})

test("an event that the stream cuts off before its blank line is dropped", async () => {
  assert.deepEqual(await collectAtEverySplit("data: one\n\ndata: cut"), [{ data: "one" }])
  assert.deepEqual(await collectAtEverySplit("data: one\n\ndata: cut\n"), [{ data: "one" }])
})

test("a byte order mark at the start is ignored", async () => {
  assert.deepEqual(await collectAtEverySplit("\uFEFFdata: one\n\n"), [{ data: "one" }])
})

test("a response without a body has no events", async () => {
  assert.deepEqual(await collect(new Response(null)), [])
})

test("a failed body rejects with its own error, after the events that arrived", async () => {
  const failure = new Error("connection lost")
  const seen: Array<SseEvent> = []
  await assert.rejects(async () => {
    for await (const event of readSseEvents(responseOf([new TextEncoder().encode("data: one\n\n")], failure))) {
      seen.push(event)
    }
  }, failure)
  assert.deepEqual(seen, [{ data: "one" }])
})

// A handler throws at an error event. The capture must still see that the reply ended, or it calls a
// complete reply incomplete and replay refuses it.
test("a consumer that stops at the last event has seen the body end", async () => {
  let ended = false
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("event: error\ndata: {}\n\n"))
    },
    pull(controller) {
      ended = true
      controller.close()
    },
  }, { highWaterMark: 0 }))

  for await (const event of readSseEvents(response)) {
    assert.equal(event.event, "error")
    break
  }

  assert.equal(ended, true)
})

test("a consumer that stops early leaves the body for its owner to cancel", async () => {
  let cancelled = false
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode("data: more\n\n"))
    },
    cancel() {
      cancelled = true
    },
  }))

  for await (const event of readSseEvents(response)) {
    assert.equal(event.data, "more")
    break
  }

  await response.body?.cancel()
  assert.equal(cancelled, true)
})

// Server-sent events: reads Copilot's as they arrive and writes the relay's own.

interface ServerSentEvent {
  event?: string
  data?: string
}

// A line ends with CRLF, LF or CR. A CR at the end of the text may be half of a CRLF, so it waits
// for the next character.
const lineEnd = /\r\n|\n|\r(?=[^])/g

/**
 * The events of a response body, each as soon as its closing blank line arrives. An event cut off
 * before that line is dropped, as the format asks. Only `event` and `data` are kept.
 *
 * Leaving the loop early does not cancel the body: inside a relay request the trace does that once
 * the handler settles.
 */
export async function* events(response: Response): AsyncGenerator<ServerSentEvent> {
  if (!response.body) {
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let event: ServerSentEvent | undefined
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    text += decoder.decode(next.value, { stream: true })
    let start = 0
    for (const end of text.matchAll(lineEnd)) {
      const line = text.slice(start, end.index)
      start = end.index + end[0].length
      if (line === "") {
        if (event) {
          yield event
        }

        event = undefined
        continue
      }

      const colon = line.indexOf(":")
      const field = line.slice(0, Math.max(colon, 0))
      const value = line.slice(colon + 1).trimStart()
      if (field === "data") {
        event ??= {}
        event.data = event.data ? `${event.data}\n${value}` : value
      } else if (field === "event") {
        event ??= {}
        event.event = value
      }
    }

    text = text.slice(start)
  }
}

export const formatEvent = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`

// Text a writer may leave waiting for a slow reader before it has to wait itself.
const maxWaitingLength = 16 * 1024

/**
 * A response body made of the text `run` writes. `run` starts at once; the body ends when it does.
 *
 * Text written in one turn of the event loop goes out as one chunk at the end of that turn. Copilot
 * often delivers several events together, and each chunk costs a pass through every stream on the
 * way and a socket write. Nothing is held for a later turn, so no event waits for the next one.
 *
 * `write` returns a promise when the reader is behind; `run` must await it. After the reader has
 * gone, writes are dropped.
 */
export const streamText = (
  run: (write: (text: string) => Promise<void> | undefined) => Promise<void>,
): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array>
  let text = ""
  let asked = false
  let scheduled = false
  let closed = false
  let outcome: { error?: unknown } | undefined
  let room: PromiseWithResolvers<void> | undefined

  const releaseWriter = () => {
    text = ""
    room?.resolve()
    room = undefined
  }

  const flush = () => {
    scheduled = false
    if (closed) {
      return
    }

    if (asked && text !== "") {
      asked = false
      controller.enqueue(encoder.encode(text))
      releaseWriter()
    }

    if (outcome && text === "") {
      closed = true
      if ("error" in outcome) {
        controller.error(outcome.error)
      } else {
        controller.close()
      }
    }
  }

  const schedule = () => {
    if (!scheduled) {
      scheduled = true
      setImmediate(flush)
    }
  }

  const settle = (value: { error?: unknown }) => {
    outcome = value
    schedule()
  }

  const write = (added: string): Promise<void> | undefined => {
    if (closed) {
      return undefined
    }

    text += added
    if (asked) {
      schedule()
    }

    if (text.length < maxWaitingLength) {
      return undefined
    }

    room ??= Promise.withResolvers()
    return room.promise
  }

  // highWaterMark 0: pull runs only when the reader waits for bytes.
  return new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value
      void run(write).then(() => settle({}), (error: unknown) => settle({ error }))
    },
    pull: () => {
      asked = true
      schedule()
    },
    cancel: () => {
      closed = true
      releaseWriter()
    },
  }, { highWaterMark: 0 })
}

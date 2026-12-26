// Writes the server-sent events the relay sends. src/copilot/sse.ts reads Copilot's.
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

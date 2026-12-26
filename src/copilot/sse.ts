// Reads the server-sent events of a Copilot reply.

export interface SseEvent {
  data?: string
  event?: string
}

/**
 * The events of a streamed reply, each as soon as its closing blank line has arrived.
 *
 * Only the fields the relay reads are kept, so an event without event or data is left out, and so is
 * one the stream ends before its blank line. Lines end in LF, CRLF or CR.
 *
 * One chunk is read ahead, so a consumer that stops at the last event, as it does at an error, has
 * still seen the body end: the capture then records a complete reply, not one cut short. A consumer
 * that stops earlier leaves the body unlocked for its owner to cancel.
 */
export async function* readSseEvents(response: Response): AsyncGenerator<SseEvent> {
  if (!response.body) {
    return
  }

  const reader = response.body.getReader()
  try {
    yield* readEvents(reader)
  } finally {
    reader.releaseLock()
  }
}

async function* readEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder()
  let event: SseEvent | undefined
  // The start of a line whose end has not arrived. It grows by joining and is never searched again,
  // so a long line that comes in many chunks is copied once.
  let partialLine = ""
  let heldReturn = ""

  // A failed read throws where it is awaited; the empty handler covers a consumer that stops first.
  const readAhead = (): ReturnType<typeof reader.read> => {
    const read = reader.read()
    read.catch(() => {})
    return read
  }

  let ahead = readAhead()
  while (true) {
    const next = await ahead
    if (!next.done) {
      ahead = readAhead()
    }

    let text = heldReturn + (next.done ? decoder.decode() : decoder.decode(next.value, { stream: true }))
    heldReturn = ""

    // A CR that ends a chunk may be half of a CRLF, so it waits for the next chunk.
    if (!next.done && text.endsWith("\r")) {
      heldReturn = "\r"
      text = text.slice(0, -1)
    }

    let lineStart = 0
    let nextReturn = text.indexOf("\r")
    while (true) {
      const lineFeed = text.indexOf("\n", lineStart)
      if (nextReturn !== -1 && nextReturn < lineStart) {
        nextReturn = text.indexOf("\r", lineStart)
      }

      const endsWithReturn = nextReturn !== -1 && (lineFeed === -1 || nextReturn < lineFeed)
      const lineEnd = endsWithReturn ? nextReturn : lineFeed
      if (lineEnd === -1) {
        break
      }

      const line = partialLine + text.slice(lineStart, lineEnd)
      partialLine = ""
      lineStart = lineEnd + (endsWithReturn && lineFeed === lineEnd + 1 ? 2 : 1)

      if (line !== "") {
        event = withField(event, line)
      } else if (event !== undefined) {
        yield event
        event = undefined
      }
    }

    if (next.done) {
      return
    }

    partialLine += text.slice(lineStart)
  }
}

// Adds a line's field to the event. A comment, or a field the relay does not read, changes nothing.
const withField = (event: SseEvent | undefined, line: string): SseEvent | undefined => {
  if (line.startsWith("data:")) {
    const value = line.slice(5).trimStart()
    return { ...event, data: event?.data ? `${event.data}\n${value}` : value }
  }

  if (line.startsWith("event:")) {
    return { ...event, event: line.slice(6).trimStart() }
  }

  return event
}

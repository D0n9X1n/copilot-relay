// A streamed native reply can last minutes. While it does, the relay must not hold the conversation it
// has already sent, unless the turn can search and so may need to send it again.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { setImmediate as nextTurn } from "node:timers/promises"
import v8 from "node:v8"
import vm from "node:vm"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-native-memory-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const { handleNativeMessages, streamNativeMessages } = await import("../../src/copilot/native")
const { withRecordedTransport } = await import("../../src/lib/request-trace")
const { flushLogs } = await import("../../src/lib/log")
type ProxyConfig = import("../../src/lib/config").ProxyConfig
type ClaudeMessagesPayload = import("../../src/claude/types").ClaudeMessagesPayload

v8.setFlagsFromString("--expose-gc")
const collectGarbage = vm.runInNewContext("gc") as () => void

const base = "https://fixture.invalid"
const config: ProxyConfig = {
  host: "127.0.0.1", port: 0, copilotBaseUrl: base, copilotToken: "fake-only", upstreamTimeoutMs: 3000,
  vsCodeVersion: "test", claudeUpstreamApi: "auto",
  modelCatalog: { baseUrl: base, models: new Map([["claude-opus-5.5", { supportedEndpoints: ["/v1/messages"] }]]) },
}

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

const frame = (event: object): Uint8Array => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)

// A reply that sends its first text and then waits until finish() is called.
const pausedReply = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController
      controller.enqueue(frame({ type: "message_start", message: { id: "msg_1", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }))
      controller.enqueue(frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))
      controller.enqueue(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }))
    },
  })
  const finish = () => {
    controller.enqueue(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }))
    controller.enqueue(frame({ type: "content_block_stop", index: 0 }))
    controller.enqueue(frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }))
    controller.enqueue(frame({ type: "message_stop" }))
    controller.close()
  }

  return { response: new Response(body, { headers: { "content-type": "text/event-stream" } }), finish }
}

const isCollected = async (conversation: WeakRef<object>): Promise<boolean> => {
  for (let attempt = 0; attempt < 10 && conversation.deref() !== undefined; attempt++) {
    await nextTurn()
    collectGarbage()
  }

  return conversation.deref() === undefined
}

const conversationWith = (tools?: ClaudeMessagesPayload["tools"]): ClaudeMessagesPayload => ({
  model: "claude-opus-5.5",
  max_tokens: 32,
  messages: [{ role: "user", content: [{ type: "text", text: "A long conversation" }] }],
  ...(tools && { tools }),
})

const answerWith = (response: Response) => ({ fetch: async () => response, refresh: async () => {} })

// Starts a request whose conversation nothing in this test refers to: a closure here would keep it.
const start = <T>(response: Response, run: (payload: ClaudeMessagesPayload) => T, tools?: ClaudeMessagesPayload["tools"]) => {
  const payload = conversationWith(tools)
  return { result: withRecordedTransport(answerWith(response), run.bind(undefined, payload)), conversation: new WeakRef(payload.messages[0]) }
}

const searchTool = { type: "web_search_20250305", name: "web_search" } as NonNullable<ClaudeMessagesPayload["tools"]>[number]

for (const { name, tools, released } of [
  { name: "a turn without a search tool lets go of its conversation", tools: undefined, released: true },
  { name: "a turn that can search keeps its conversation", tools: [searchTool], released: false },
]) {
  test(`while a native reply streams, ${name}`, async () => {
    const reply = pausedReply()
    const written: Array<string> = []
    const { result, conversation } = start(
      reply.response,
      (payload) => handleNativeMessages(config, payload, { requestId: "native-memory" }, async (event) => {
        written.push(JSON.stringify(event))
      }),
      tools,
    )
    while (written.length < 3) {
      await nextTurn()
    }

    assert.equal(await isCollected(conversation), released)

    reply.finish()
    await result
    assert.match(written.join("\n"), /"text":"Hel".*"text":"lo".*"stop_reason":"end_turn".*message_stop/s)
  })
}

test("while Codex reads a native reply, the relay lets go of the conversation", async () => {
  const reply = pausedReply()
  const { result, conversation } = start(reply.response, (payload) =>
    streamNativeMessages(config, payload, { requestId: "native-memory-codex", client: "codex" }))
  const events = await result
  assert.equal((await events.next()).value?.type, "message_start")

  assert.equal(await isCollected(conversation), true)

  reply.finish()
  const types: Array<string> = []
  for await (const event of events) {
    types.push(event.type)
  }

  assert.equal(types.at(-1), "message_stop")
})

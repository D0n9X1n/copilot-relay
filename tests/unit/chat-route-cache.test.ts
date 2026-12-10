import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-chat-cache-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const { translateToOpenAI } = await import("../../src/claude/translate")
const { foldClaudeToolChanges } = await import("../../src/claude/tool-changes")
const { buildResponsesRequestPayload } = await import("../../src/copilot/responses")
const { runtimeState } = await import("../../src/lib/state")
const { createServer: createRelay } = await import("../../src/server")
const { withRecordedTransport } = await import("../../src/lib/request-trace")
const { flushLogs, withoutConsoleLogging } = await import("../../src/lib/log")
type ClaudeMessagesPayload = import("../../src/claude/types").ClaudeMessagesPayload
type Message = import("../../src/copilot/types").Message

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

test.beforeEach(() => {
  runtimeState.modelRouting = { models: ["gpt-6-astra", "claude-opus-5.5", "gemini-4-neon"] }
})

test.afterEach(() => {
  delete runtimeState.modelRouting
  delete runtimeState.modelCatalog
})

const chatRoute = { endpoint: "/chat/completions" } as const
const reminder = (text: string): Message => ({ role: "user", content: `<system-reminder>\n${text}\n</system-reminder>` })

// Claude Code sends cache_control on content blocks; the Claude types do not declare it.
const claudeCode = (payload: object): ClaudeMessagesPayload => payload as ClaudeMessagesPayload

const unmarked = (message: Message): Message => {
  const copy = { ...message }
  delete copy.copilot_cache_control
  return copy
}

// The request shape Claude Code 2.1.288 sent through the relay, without its text: two
// system blocks with breakpoints and, on every request, a token reminder as the last
// message holding the newest breakpoint. Earlier reminders are replayed as plain strings.
const tokenReminder = (turn: number): string => `<total_tokens>${1000 - turn} tokens left</total_tokens>`

const claudeCodeTurn = (turns: number): ClaudeMessagesPayload => {
  const messages: object[] = [{ role: "user", content: [{ type: "text", text: "Read the fixtures." }] }]
  for (let turn = 1; turn <= turns; turn++) {
    if (turn > 1) {
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: `toolu_${turn}`, name: "Read", input: { file_path: `/fixture-${turn}` } }] })
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${turn}`, content: `Fixture ${turn}.` }] })
    }

    if (turn === turns) {
      messages.push({ role: "system", content: [{ type: "text", text: tokenReminder(turn), cache_control: { type: "ephemeral" } }] })
    } else {
      messages.push({ role: "system", content: tokenReminder(turn) })
    }
  }

  return claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 64,
    system: [
      { type: "text", text: "Static instructions.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Session context.", cache_control: { type: "ephemeral" } },
    ],
    tools: [{ name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
    messages,
  })
}

test("Claude chat route sends mid-conversation system turns as in-place reminder turns", () => {
  const payload: ClaudeMessagesPayload = {
    model: "claude-opus-5.5",
    max_tokens: 32,
    system: "Stable prompt.",
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: "Operator note." },
      { role: "assistant", content: "Hello" },
      { role: "system", content: [{ type: "text", text: "Part one." }, { type: "text", text: "Part two." }] },
    ],
  }

  const translated = translateToOpenAI(payload, undefined, undefined, chatRoute)

  assert.equal(translated.model, "claude-opus-5.5")
  assert.deepEqual(translated.messages, [
    { role: "system", content: "Stable prompt." },
    { role: "user", content: "Hi" },
    reminder("Operator note."),
    { role: "assistant", content: "Hello" },
    reminder("Part one.\n\nPart two."),
  ])
})

test("system turns keep the system role off the Claude chat route", () => {
  const messages: ClaudeMessagesPayload["messages"] = [
    { role: "user", content: "Hi" },
    { role: "system", content: "Operator note." },
  ]
  const expected = [{ role: "user", content: "Hi" }, { role: "system", content: "Operator note." }]

  // GPT on either translated endpoint, and Claude when the chat endpoint is not selected.
  for (const [model, options] of [
    ["gpt-6-astra", chatRoute],
    ["gpt-6-astra", { endpoint: "/responses" }],
    ["claude-opus-5.5", {}],
    ["claude-opus-5.5", { endpoint: "/responses" }],
  ] as const) {
    assert.deepEqual(translateToOpenAI({ model, max_tokens: 32, messages }, undefined, undefined, options).messages, expected)
  }

  // The decision uses the admitted upstream model, not a later routing generation.
  runtimeState.modelRouting = { models: ["gpt-4.1"] }
  const routed = translateToOpenAI({ model: "claude-opus-5.5", max_tokens: 32, messages }, undefined, undefined, { ...chatRoute, upstreamModel: "gpt-4.1" })
  assert.equal(routed.model, "gpt-4.1")
  assert.deepEqual(routed.messages, expected)
})

test("Chat cache hints follow the endpoint without changing operator roles or unmarked history", () => {
  const mark = { type: "ephemeral" }
  for (const model of ["gpt-6.2-astra", "gemini-4-neon", "grok-4.7", "future-catalog-model"]) {
    let previous: Message[] = []
    for (const turns of [1, 2]) {
      const input = { ...claudeCodeTurn(turns), model }
      const original = structuredClone(input)
      const messages = translateToOpenAI(input, undefined, undefined, { ...chatRoute, upstreamModel: model }).messages
      assert.deepEqual(messages[0]?.copilot_cache_control, mark, model)
      assert.deepEqual(messages.at(-1), { role: "system", content: tokenReminder(turns), copilot_cache_control: mark })
      assert.deepEqual(messages.slice(0, previous.length).map(unmarked), previous)
      assert.deepEqual(input, original)
      previous = messages.map(unmarked)
    }
  }
})

test("additional Chat routes keep the last four distinct caller-marked messages", () => {
  const mark = { type: "ephemeral" }
  const payload = claudeCode({ model: "gemini-4-neon", max_tokens: 16, messages: Array.from({ length: 6 }, (_, index) => ({
    role: "user", content: [{ type: "text", text: String(index), cache_control: mark }],
  })) })
  const { messages } = translateToOpenAI(payload, undefined, undefined, chatRoute)
  assert.deepEqual(messages.map((message) => message.copilot_cache_control), [undefined, undefined, mark, mark, mark, mark])
})

test("cache breakpoints map to Chat messages but not to Responses or an unknown endpoint", () => {
  const payload = claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    system: [
      { type: "text", text: "Static prompt.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Session prompt.", cache_control: { type: "ephemeral" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "Read the fixture." }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/fixture" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Fixture.", cache_control: { type: "ephemeral" } }] },
    ],
  })
  const original = structuredClone(payload)

  const translated = translateToOpenAI(payload, undefined, undefined, chatRoute)

  assert.deepEqual(translated.messages.map((message) => message.role), ["system", "user", "assistant", "tool"])
  assert.deepEqual(translated.messages.map((message) => message.copilot_cache_control), [{ type: "ephemeral" }, undefined, undefined, { type: "ephemeral" }])
  assert.deepEqual(payload, original)

  for (const [model, options] of [["claude-opus-5.5", {}], ["gpt-6-astra", { endpoint: "/responses" }]] as const) {
    const other = translateToOpenAI({ ...payload, model }, undefined, undefined, options)
    assert.ok(other.messages.every((message) => message.copilot_cache_control === undefined))
  }
})

test("a breakpoint on a turn that translates to nothing marks the previous message", () => {
  const translated = translateToOpenAI(claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    output_config: { effort: "low" },
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: [{ type: "text", text: "", cache_control: { type: "ephemeral" } }], output_config: { effort: "high" } },
      { role: "user", content: "Continue" },
    ],
  }), undefined, undefined, chatRoute)

  assert.equal(translated.reasoning_effort, "high")
  assert.deepEqual(translated.messages, [
    { role: "user", content: "Hi", copilot_cache_control: { type: "ephemeral" } },
    { role: "user", content: "Continue" },
  ])
})

test("a breakpoint marks the translated message that holds its block", () => {
  const mark = { type: "ephemeral" } as const
  const toolUse = (id: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: `/${id}` } })
  const result = (id: string, marked = false) => ({ type: "tool_result", tool_use_id: id, content: `Result ${id}.`, ...(marked && { cache_control: mark }) })
  const note = (marked = false) => ({ type: "text", text: "Note.", ...(marked && { cache_control: mark }) })

  // handleUserMessage emits one tool message per result, then one user message for the rest.
  const cases: Array<[Array<object>, Array<typeof mark | undefined>]> = [
    [[result("a", true), result("b"), note()], [mark, undefined, undefined]],
    [[result("a"), result("b", true), note()], [undefined, mark, undefined]],
    [[result("a"), result("b"), note(true)], [undefined, undefined, mark]],
    [[result("a", true), result("b", true)], [mark, mark]],
    [[result("a", true), result("b")], [mark, undefined]],
  ]

  for (const [content, expected] of cases) {
    const translated = translateToOpenAI(claudeCode({
      model: "claude-opus-5.5",
      max_tokens: 32,
      messages: [
        { role: "user", content: "Read both." },
        { role: "assistant", content: [toolUse("a"), toolUse("b")] },
        { role: "user", content },
      ],
    }), undefined, undefined, chatRoute)
    const trailing = translated.messages.slice(2)

    assert.deepEqual(trailing.map((message) => message.role), ["tool", "tool", "user"].slice(0, expected.length))
    assert.deepEqual(trailing.map((message) => message.copilot_cache_control), expected)
  }
})

test("a null system prompt adds no system message on the Claude chat route", () => {
  // Outside the declared type, but a client may send an absent field as null.
  const translated = translateToOpenAI(claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    system: null,
    messages: [{ role: "user", content: "Hi" }],
  }), undefined, undefined, chatRoute)

  assert.deepEqual(translated.messages, [{ role: "user", content: "Hi" }])
})

test("an empty system turn adds no reminder on the Claude chat route", () => {
  const translated = translateToOpenAI({
    model: "claude-opus-5.5",
    max_tokens: 32,
    messages: [{ role: "user", content: "Hi" }, { role: "system", content: "  " }, { role: "user", content: "Continue" }],
  }, undefined, undefined, chatRoute)

  assert.deepEqual(translated.messages, [{ role: "user", content: "Hi" }, { role: "user", content: "Continue" }])
})

test("a text-bearing effort switch still sets effort when its text becomes a reminder", () => {
  const translated = translateToOpenAI({
    model: "claude-opus-5.5",
    max_tokens: 32,
    output_config: { effort: "low" },
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "system", content: [{ type: "text", text: "Review carefully." }], output_config: { effort: "high" } },
      { role: "user", content: "Continue" },
    ],
  }, undefined, undefined, chatRoute)

  assert.equal(translated.reasoning_effort, "high")
  assert.deepEqual(translated.messages, [
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Hello" },
    reminder("Review carefully."),
    { role: "user", content: "Continue" },
  ])
})

test("Claude Code-shaped turns translate to an append-only prefix with no later system turn", () => {
  let previous: Message[] | undefined
  for (let turns = 1; turns <= 4; turns++) {
    const messages = translateToOpenAI(claudeCodeTurn(turns), undefined, undefined, chatRoute).messages

    assert.deepEqual(messages.slice(1).filter((message) => message.role === "system"), [])
    assert.deepEqual(messages[0]?.copilot_cache_control, { type: "ephemeral" })
    assert.deepEqual(messages.at(-1), { ...reminder(tokenReminder(turns)), copilot_cache_control: { type: "ephemeral" } })
    if (previous) {
      assert.deepEqual(messages.slice(0, previous.length).map(unmarked), previous.map(unmarked))
    }

    previous = messages
  }
})

test("the Responses payload carries no copilot_cache_control", () => {
  const translated = translateToOpenAI(claudeCodeTurn(2), undefined, undefined, chatRoute)
  assert.ok(translated.messages.some((message) => message.copilot_cache_control !== undefined))

  const responses = buildResponsesRequestPayload(translated, "low")

  assert.equal(JSON.stringify(responses).includes("copilot_cache_control"), false)
})

test("the relay sends Claude Code turns upstream as an append-only, cache-marked chat prefix", async () => {
  const sent: Array<{ path: string; messages: Message[] }> = []
  const usages: Array<{ input_tokens?: number; cache_read_input_tokens?: number }> = []

  await withRecordedTransport({
    fetch: async (request) => {
      sent.push({ path: request.path, messages: JSON.parse(request.body ?? "{}").messages })
      return Response.json({
        id: "chat_fixture",
        model: "claude-opus-5.5",
        created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001, prompt_tokens_details: { cached_tokens: 900 } },
      })
    },
    refresh: async () => {},
  }, async () => {
    const app = createRelay({ host: "localhost", port: 0, copilotBaseUrl: "https://fixture.invalid", copilotToken: "fixture", vsCodeVersion: "test", upstreamTimeoutMs: 1000, claudeUpstreamApi: "chat-completions" })
    for (const turns of [1, 2]) {
      const response = await app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(claudeCodeTurn(turns)),
      }))
      assert.equal(response.status, 200)
      const body = await response.json() as { usage: { input_tokens?: number; cache_read_input_tokens?: number } }
      usages.push(body.usage)
    }
  })

  assert.equal(sent.length, 2)
  for (const request of sent) {
    assert.ok(request.path.endsWith("/chat/completions"))
    assert.deepEqual(request.messages.slice(1).filter((message) => message.role === "system"), [])
    assert.deepEqual(request.messages.at(-1)?.copilot_cache_control, { type: "ephemeral" })
  }

  const [first, second] = sent
  assert.ok(first && second)
  assert.deepEqual(second.messages.slice(0, first.messages.length).map(unmarked), first.messages.map(unmarked))

  // Chat usage keeps cached input in cache_read_input_tokens and the rest in input_tokens.
  assert.deepEqual(usages.map((usage) => [usage.input_tokens, usage.cache_read_input_tokens]), [[100, 900], [100, 900]])
})

// In auto mode a Claude model with no native Messages endpoint goes to /chat/completions.
// createChatCompletions retries an unsupported_api_for_model failure on /responses with the
// same translated payload unless the catalog rules /responses out, so only then is the
// history adapted for the chat route.
const autoModeCases: Array<[string[] | undefined, boolean]> = [
  [undefined, false],
  [["/chat/completions", "/responses"], false],
  [["/chat/completions"], true],
]

for (const [supportedEndpoints, adapted] of autoModeCases) {
  test(`auto mode with catalog endpoints ${String(supportedEndpoints)} ${adapted ? "adapts" : "keeps"} Claude chat history`, async () => {
    const sent: Array<{ path: string; body: Record<string, unknown>; apiVersion: string | null }> = []
    let status = 0

    await withRecordedTransport({
      fetch: async (request) => {
        const apiVersion = new Headers(request.headers).get("x-github-api-version")
        sent.push({ path: request.path, body: JSON.parse(request.body ?? "{}"), apiVersion })

        if (request.path.endsWith("/responses")) {
          return Response.json({
            id: "resp_fixture",
            model: "claude-opus-5.5",
            created_at: 1,
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          })
        }

        // Copilot refuses the chat endpoint for this model.
        return Response.json({ error: { code: "unsupported_api_for_model" } }, { status: 400 })
      },
      refresh: async () => {},
    }, async () => {
      const app = createRelay({
        host: "localhost",
        port: 0,
        copilotBaseUrl: "https://fixture.invalid",
        copilotToken: "fixture",
        vsCodeVersion: "test",
        upstreamTimeoutMs: 1000,
        claudeUpstreamApi: "auto",
        modelCatalog: { baseUrl: "https://fixture.invalid", models: new Map([["claude-opus-5.5", { supportedEndpoints }]]) },
      })
      const response = await withoutConsoleLogging(() => app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(claudeCode({
          model: "claude-opus-5.5",
          max_tokens: 32,
          messages: [
            { role: "user", content: "Hi" },
            { role: "system", content: [{ type: "text", text: "Operator note.", cache_control: { type: "ephemeral" } }] },
          ],
        })),
      })))
      await response.text()
      status = response.status
    })

    const [chat, retry] = sent
    // Copilot rejects a chat request that ends on a non-user turn, so the shared chat layer
    // appends a user turn after a trailing system turn. The adapted reminder already is one.
    const expectedChat = adapted
      ? [{ role: "user", content: "Hi" }, { ...reminder("Operator note."), copilot_cache_control: { type: "ephemeral" } }]
      : [{ role: "user", content: "Hi" }, { role: "system", content: "Operator note.", copilot_cache_control: { type: "ephemeral" } }, { role: "user", content: "Continue based on the context above." }]

    assert.ok(chat?.path.endsWith("/chat/completions"))
    assert.deepEqual(chat.body.messages, expectedChat)
    // Only the model catalog asks for a newer API version; inference and its retry keep the default.
    assert.deepEqual(sent.map((request) => request.apiVersion), sent.map(() => "2025-04-01"))

    if (adapted) {
      // No retry is possible, so the adapted history never reaches /responses.
      assert.equal(sent.length, 1)
      assert.equal(status, 400)
    } else {
      assert.equal(sent.length, 2)
      assert.equal(status, 200)
      assert.ok(retry?.path.endsWith("/responses"))

      const input = retry.body.input
      assert.ok(Array.isArray(input))
      assert.equal(input.at(-1)?.role, "system")
      assert.ok(JSON.stringify(input.at(-1)).includes("Operator note."))
      assert.equal(JSON.stringify(retry.body).includes("<system-reminder>"), false)
      assert.equal(JSON.stringify(retry.body).includes("copilot_cache_control"), false)
    }
  })
}

test("a retry keeps the initiator of the attempt it replaces", async () => {
  const initiators: Array<string | null> = []
  let lastPath = ""
  // A transient failure, an expired token, then Copilot refusing the chat endpoint for this model.
  const failures = [
    new Response("busy", { status: 503 }),
    new Response("unauthorized", { status: 401 }),
    Response.json({ error: { code: "unsupported_api_for_model" } }, { status: 400 }),
  ]

  await withRecordedTransport({
    fetch: async (request) => {
      initiators.push(new Headers(request.headers).get("x-initiator"))
      lastPath = request.path
      const failure = failures.shift()
      if (failure) {
        return failure
      }

      return Response.json({
        id: "resp_fixture",
        model: "claude-opus-5.5",
        created_at: 1,
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      })
    },
    refresh: async () => {},
  }, async () => {
    const app = createRelay({
      host: "localhost",
      port: 0,
      copilotBaseUrl: "https://fixture.invalid",
      copilotToken: "fixture",
      vsCodeVersion: "test",
      upstreamTimeoutMs: 30_000,
      refreshCopilotToken: async () => {},
      claudeUpstreamApi: "auto",
      modelCatalog: { baseUrl: "https://fixture.invalid", models: new Map([["claude-opus-5.5", { supportedEndpoints: undefined }]]) },
    })
    const response = await withoutConsoleLogging(() => app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-5.5",
        max_tokens: 32,
        messages: [
          { role: "user", content: "Fix the failing test." },
          { role: "assistant", content: "Fixed it." },
          { role: "user", content: "Now add a test." },
        ],
      }),
    })))
    await response.text()
    assert.equal(response.status, 200)
  })

  // The person's prompt stays "user" on the 5xx retry, the token-refresh retry and the /responses fallback.
  assert.deepEqual(initiators, ["user", "user", "user", "user"])
  assert.ok(lastPath.endsWith("/responses"))
})

for (const responsesStatus of [200, 400]) {
  test(`no_available_model_endpoints retries once on /responses (responses ${responsesStatus})`, async () => {
    const sent: Array<{ path: string }> = []
    const refusal = () => Response.json({ error: { code: "no_available_model_endpoints" } }, { status: 400 })
    runtimeState.modelRouting = { models: ["mai-code-2", "claude-opus-5.5"] }
    let status = 0

    await withRecordedTransport({
      fetch: async (request) => {
        sent.push({ path: request.path })
        if (request.path.endsWith("/responses") && responsesStatus === 200) {
          return Response.json({
            id: "resp_fixture",
            model: "mai-code-2",
            created_at: 1,
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          })
        }

        return refusal()
      },
      refresh: async () => {},
    }, async () => {
      const app = createRelay({
        host: "localhost",
        port: 0,
        copilotBaseUrl: "https://fixture.invalid",
        copilotToken: "fixture",
        vsCodeVersion: "test",
        upstreamTimeoutMs: 1000,
        claudeUpstreamApi: "auto",
        modelCatalog: {
          baseUrl: "https://fixture.invalid",
          models: new Map([["mai-code-2", { type: "chat", supportedEndpoints: ["/chat/completions", "/responses"] }]]),
        },
      })
      const response = await withoutConsoleLogging(() => app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mai-code-2", max_tokens: 32, messages: [{ role: "user", content: "Hi" }] }),
      })))
      await response.text()
      status = response.status
    })

    assert.deepEqual(sent.map((request) => request.path.split("/").pop()), ["completions", "responses"])
    assert.equal(status, responsesStatus)
  })
}

// Claude Code surfaces a deferred tool mid-conversation with a system message that holds its
// announcement text and a tool-change block.
const surfacedTool = { name: "EnterWorktree", description: "Create a git worktree.", input_schema: { type: "object", properties: {} } }
const toolAddition = { type: "tool_addition", tool: { type: "tool_definition", definition: surfacedTool } }

test("a tool change in a system turn keeps its text as the reminder and adds the tool on the Claude chat route", () => {
  const translated = translateToOpenAI(foldClaudeToolChanges(claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    tools: [{ name: "Read", input_schema: { type: "object", properties: {} } }],
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: [{ type: "text", text: "EnterWorktree is now available." }, toolAddition] },
    ],
  })), undefined, undefined, chatRoute)

  assert.deepEqual(translated.messages, [{ role: "user", content: "Hi" }, reminder("EnterWorktree is now available.")])
  assert.deepEqual(translated.tools?.map((tool) => tool.function.name), ["Read", "EnterWorktree"])
})

test("a tool-only system turn adds no message, and its breakpoint marks the previous message", () => {
  const payload = claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: [{ ...toolAddition, cache_control: { type: "ephemeral" } }] },
    ],
  })

  for (const model of ["claude-opus-5.5", "gpt-6-astra"]) {
    assert.deepEqual(translateToOpenAI(foldClaudeToolChanges({ ...payload, model }), undefined, undefined, chatRoute).messages, [
      { role: "user", content: "Hi", copilot_cache_control: { type: "ephemeral" } },
    ])
  }

  // Off Chat a tool-only turn adds neither a message nor a breakpoint.
  for (const [model, options] of [["gpt-6-astra", { endpoint: "/responses" }], ["claude-opus-5.5", {}]] as const) {
    assert.deepEqual(translateToOpenAI(foldClaudeToolChanges({ ...payload, model }), undefined, undefined, options).messages, [{ role: "user", content: "Hi" }])
  }
})

test("a tool change keeps the system role for its text off the Claude chat route", () => {
  const translated = translateToOpenAI(foldClaudeToolChanges(claudeCode({
    model: "gpt-6-astra",
    max_tokens: 32,
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: [{ type: "text", text: "Now available." }, toolAddition] },
    ],
  })), undefined, undefined, { endpoint: "/responses" })

  assert.deepEqual(translated.messages, [{ role: "user", content: "Hi" }, { role: "system", content: "Now available." }])
  assert.deepEqual(translated.tools?.map((tool) => tool.function.name), ["EnterWorktree"])
})

test("a legacy empty system turn keeps today's translation", () => {
  const messages: ClaudeMessagesPayload["messages"] = [{ role: "user", content: "Hi" }, { role: "system", content: [] }]

  assert.deepEqual(translateToOpenAI({ model: "gpt-6-astra", max_tokens: 32, messages }, undefined, undefined, chatRoute).messages, [
    { role: "user", content: "Hi" },
    { role: "system", content: "" },
  ])
})

test("an effort control beside a tool change waits for the next user turn", () => {
  const payload = claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    output_config: { effort: "low" },
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "system", content: [toolAddition], output_config: { effort: "high" } },
    ],
  })

  // Pending: no user turn follows the control yet, so the request's own effort applies.
  assert.equal(translateToOpenAI(foldClaudeToolChanges(payload), undefined, undefined, chatRoute).reasoning_effort, "low")
})

test("an effort control beside a tool change still sets the next turn's effort", () => {
  const translated = translateToOpenAI(foldClaudeToolChanges(claudeCode({
    model: "claude-opus-5.5",
    max_tokens: 32,
    output_config: { effort: "low" },
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "system", content: [toolAddition], output_config: { effort: "high" } },
      { role: "user", content: "Continue" },
    ],
  })), undefined, undefined, chatRoute)

  assert.equal(translated.reasoning_effort, "high")
  assert.deepEqual(translated.messages, [
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Hello" },
    { role: "user", content: "Continue" },
  ])
})

// Upstream request bodies recorded from the relay before tool changes were accepted. A request
// without a tool change must still serialize to these exact bytes on every translated route.
const legacyUpstreamBytes: Record<string, string> = {
  "gpt-chat": "{\"model\":\"gpt-6.2-astra\",\"messages\":[{\"role\":\"system\",\"content\":\"Stable prompt.\"},{\"role\":\"user\",\"content\":\"Hi\"},{\"role\":\"system\",\"content\":\"\"},{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"toolu_1\",\"type\":\"function\",\"function\":{\"name\":\"Read\",\"arguments\":\"{\\\"file_path\\\":\\\"/a\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolu_1\",\"content\":\"A.\"},{\"role\":\"system\",\"content\":\"Operator note.\"},{\"role\":\"user\",\"content\":\"Continue\"}],\"max_tokens\":32,\"reasoning_effort\":\"high\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"Read\",\"description\":\"Read a file.\",\"parameters\":{\"type\":\"object\",\"properties\":{\"file_path\":{\"type\":\"string\"}}}}}]}",
  "claude-chat": "{\"model\":\"claude-opus-5.5\",\"messages\":[{\"role\":\"system\",\"content\":\"Stable prompt.\",\"copilot_cache_control\":{\"type\":\"ephemeral\"}},{\"role\":\"user\",\"content\":\"Hi\"},{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"toolu_1\",\"type\":\"function\",\"function\":{\"name\":\"Read\",\"arguments\":\"{\\\"file_path\\\":\\\"/a\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolu_1\",\"content\":\"A.\"},{\"role\":\"user\",\"content\":\"<system-reminder>\\nOperator note.\\n</system-reminder>\"},{\"role\":\"user\",\"content\":\"Continue\"}],\"max_tokens\":32,\"reasoning_effort\":\"high\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"Read\",\"description\":\"Read a file.\",\"parameters\":{\"type\":\"object\",\"properties\":{\"file_path\":{\"type\":\"string\"}}}}}]}",
  "gpt-responses": "{\"model\":\"gpt-6.2-astra\",\"input\":[{\"role\":\"system\",\"content\":\"Stable prompt.\"},{\"role\":\"user\",\"content\":\"Hi\"},{\"type\":\"function_call\",\"call_id\":\"toolu_1\",\"name\":\"Read\",\"arguments\":\"{\\\"file_path\\\":\\\"/a\\\"}\"},{\"type\":\"function_call_output\",\"call_id\":\"toolu_1\",\"output\":\"A.\"},{\"role\":\"system\",\"content\":\"Operator note.\"},{\"role\":\"user\",\"content\":\"Continue\"}],\"max_output_tokens\":32,\"prompt_cache_key\":\"cr-sys-910f1301d18108d5ea86b251bcd59d7f\",\"tools\":[{\"type\":\"function\",\"name\":\"Read\",\"description\":\"Read a file.\",\"parameters\":{\"type\":\"object\",\"properties\":{\"file_path\":{\"type\":\"string\"}}},\"strict\":false}],\"reasoning\":{\"effort\":\"high\"}}"
}

test("a request without tool changes serializes to the same upstream bytes as before", () => {
  runtimeState.modelRouting = { models: ["gpt-6.2-astra", "claude-opus-5.5"] }
  const payload = claudeCode({
    model: "gpt-6.2-astra",
    max_tokens: 32,
    system: [{ type: "text", text: "Stable prompt.", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Read", description: "Read a file.", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: [] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "A." }] },
      { role: "system", content: [{ type: "text", text: "Operator note." }], output_config: { effort: "high" } },
      { role: "user", content: "Continue" },
    ],
  })

  for (const [label, model, endpoint] of [
    ["gpt-chat", "gpt-6.2-astra", "/chat/completions"],
    ["claude-chat", "claude-opus-5.5", "/chat/completions"],
    ["gpt-responses", "gpt-6.2-astra", "/responses"],
  ] as const) {
    const chat = translateToOpenAI(foldClaudeToolChanges({ ...payload, model }), undefined, undefined, { endpoint })
    const body = endpoint === "/responses" ? buildResponsesRequestPayload(chat, "high") : chat
    // The only intentional wire difference from the recorded GPT Chat body is the client's
    // explicit system breakpoint. Removing it must recover the exact recorded bytes.
    if (label === "gpt-chat") {
      assert.deepEqual(chat.messages[0]?.copilot_cache_control, { type: "ephemeral" })
      assert.equal(JSON.stringify({ ...chat, messages: chat.messages.map(unmarked) }), legacyUpstreamBytes[label], label)
    } else {
      assert.equal(JSON.stringify(body), legacyUpstreamBytes[label], label)
    }
  }
})

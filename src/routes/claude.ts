// Claude Code route surface: /v1/messages, /v1/messages/count_tokens, and /v1/models.
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"

import {
  type ClaudeAssistantContentBlock,
  type ClaudeMessagesPayload,
  type ClaudeResponse,
  type ClaudeStreamEventData,
  type ClaudeStreamState,
} from "~/claude/types"
import { removeBillingLine } from "~/claude/billing-line"
import { getClaudeRequestInitiator } from "~/claude/initiator"
import { foldClaudeToolChanges } from "~/claude/tool-changes"
import {
  translateToClaude,
  translateToOpenAI,
  validateClaudeMessages,
} from "~/claude/translate"
import {
  translateChunkToClaudeEvents,
  translateErrorToClaudeErrorEvent,
} from "~/claude/stream"
import {
  createClaudeToolNameMapper,
  getToolNameMapperOptionsForModel,
} from "~/claude/tool-names"
import {
  createClaudeWebSearchResponse,
  createFinalWebSearchPayload,
  getClaudeWebSearchToolCallsFromChatResponse,
  createWebSearchResolver,
  hasClaudeWebSearch,
  mergeWebSearchAndFinalResponse,
  prepareClaudeWebSearchDecisionPayload,
  runClaudeWebSearches,
} from "~/claude/web-search"
import { resolveWebSearchStreamDecision } from "~/claude/web-search-stream"
import type { ProxyEnv } from "~/lib/config"
import { HTTPError, ModelCapabilityError, ProxyNotImplementedError } from "~/lib/error"
import { log } from "~/lib/log"
import { credentialPattern, redactedMarker } from "~/lib/redact"
import { printableCell } from "~/lib/terminal"
import { getRequestReasoningEffort, getSlotModelIds, normalizeCopilotModelId, routeModelSlot, slotModelId } from "~/lib/models"
import { getClaudeTurnEffort, UpstreamToolInputError } from "~/claude/utils"
import { getTokenCount, isSupportedTokenizer, type TokenizerModel } from "~/lib/tokenizer"
import type { ChatCompletionChunk, ChatCompletionResponse } from "~/copilot/types"
import { createChatCompletions } from "~/copilot/chat"
import { createCopilotRequestSignal, throwIfRequestAborted } from "~/copilot/client"
import { isChatStreamDone, isEmptyChatStreamEvent, readChatChunk, type ChatStreamEvent } from "~/copilot/stream"
import {
  ensureCopilotModelCatalog,
  getCachedCopilotModel,
  pinCopilotModelCatalog,
  resolveModelReasoningEffort,
} from "~/copilot/models"
import { requireCopilotEndpoint, selectCopilotEndpoint } from "~/copilot/endpoint"
import {
  handleNativeMessages,
  shouldUseNativeMessages,
  validateNativeMessages,
  validateNativeModelEffort,
} from "~/copilot/native"

export const claudeRoutes = new Hono<ProxyEnv>()

const createTokenCountModel = (modelId: string, tokenizer = "o200k_base"): TokenizerModel => ({
  capabilities: { tokenizer },
  id: modelId,
})

const errorHeaders = (response: Response): Headers => {
  const headers = new Headers()
  for (const name of ["content-type", "retry-after", "x-request-id", "x-github-request-id", "x-copilot-service-request-id"]) {
    const value = response.headers.get(name)
    if (value !== null) {
      headers.set(name, value)
    }
  }

  return headers
}

// The "sk-" inside "task-model" is not a credential prefix.
const responseCredentialPattern = new RegExp(`(?<![A-Za-z0-9])${credentialPattern.source}`)

const safeErrorText = (text: string): string => {
  const value = printableCell(text)
  return responseCredentialPattern.test(value) ? redactedMarker : value
}

const safeModelLabel = (model: string): string => {
  if (model.length > 128 || printableCell(model) !== model || /https?:/i.test(model) || responseCredentialPattern.test(model)) {
    return redactedMarker
  }

  return /^[\w.\[\]-]+(?:[/:][\w.\[\]-]+)*$/.test(model) ? model : redactedMarker
}

const modelErrorResponse = (model: string, text: string, response: Response): Response => {
  const label = `model=${safeModelLabel(model)}`
  const message = `Upstream request failed (${label}, HTTP ${response.status}).`
  const headers = errorHeaders(response)
  headers.set("content-type", "application/json")
  const init = { status: response.status, statusText: response.statusText, headers }
  try {
    const body = JSON.parse(text, (_key, value: unknown) => typeof value === "string" ? safeErrorText(value) : value)
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      if (!Object.hasOwn(body, "error")) {
        body.type ??= "error"
        body.error = { type: "api_error", message: body.message }
      }

      const details = typeof body.error === "object" && body.error !== null && !Array.isArray(body.error) ? body.error : body
      details.message = typeof details.message === "string" ? `${details.message} (${label})` : message
      return Response.json(body, init)
    }
  } catch {
    // A non-JSON upstream error can contain transport details that are not safe to return.
  }

  return Response.json({ type: "error", error: { type: "api_error", message } }, init)
}

const isNonStreamingResponse = (
  response: Awaited<ReturnType<typeof createChatCompletions>>,
): response is ChatCompletionResponse =>
  typeof response === "object"
  && response !== null
  && Object.hasOwn(response, "choices")

const getClaudeRequestedThinkEffort = (
  payload: ClaudeMessagesPayload,
): string => getClaudeTurnEffort(payload).requested ?? "unset"

const getClaudeRequestedThinking = (
  payload: ClaudeMessagesPayload,
): string => {
  if (!payload.thinking) {
    return "none"
  }

  return [
    `type:${payload.thinking.type}`,
    `budget:${payload.thinking.budget_tokens ?? "none"}`,
  ].join(",")
}

const emptyStreamBlock = (block: ClaudeAssistantContentBlock): ClaudeAssistantContentBlock => {
  if (block.type === "text") {
    return { ...block, text: "" }
  }

  if (block.type === "thinking") {
    return { ...block, thinking: "" }
  }

  if (block.type === "tool_use" || block.type === "server_tool_use") {
    return { ...block, input: {} }
  }

  return block
}

const eventsFromClaudeResponse = (
  response: ClaudeResponse,
): Array<ClaudeStreamEventData> => {
  // When Claude Code asks for streaming but Copilot returned a completed JSON
  // response, synthesize the minimal Claude SSE sequence so client bookkeeping
  // remains identical to a real streaming response.
  const events: Array<ClaudeStreamEventData> = [
    {
      type: "message_start",
      message: {
        id: response.id,
        type: response.type,
        role: response.role,
        content: [],
        model: response.model,
        stop_reason: null,
        stop_sequence: null,
        usage: response.usage,
      },
    },
  ]

  response.content.forEach((block: ClaudeAssistantContentBlock, index) => {
    events.push({
      type: "content_block_start",
      index,
      content_block: emptyStreamBlock(block),
    })

    if (block.type === "text") {
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      })
    } else if (block.type === "thinking") {
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: block.thinking },
      })
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      events.push({
        type: "content_block_delta",
        index,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify(block.input),
        },
      })
    }

    events.push({ type: "content_block_stop", index })
  })

  events.push({
    type: "message_delta",
    delta: {
      stop_reason: response.stop_reason,
      stop_sequence: response.stop_sequence,
    },
    usage: response.usage,
  })
  events.push({ type: "message_stop" })
  return events
}

// Emits a completed response into a stream that is already open.
//
// Used when the web-search decision pass streamed a preamble before the search
// was detected: message_start has gone out and some block indices are spent, so
// the search blocks have to continue that message. Mirrors
// eventsFromClaudeResponse minus message_start, with indices taken from the
// live stream state. The result is the native shape for a search turn —
// text -> server_tool_use -> web_search_tool_result -> text.
const continuationEventsFromClaudeResponse = (
  response: ClaudeResponse,
  state: ClaudeStreamState,
): Array<ClaudeStreamEventData> => {
  const events: Array<ClaudeStreamEventData> = []

  // The preamble block may still be open if the tool call arrived mid-text.
  if (state.contentBlockOpen) {
    events.push({ type: "content_block_stop", index: state.contentBlockIndex })
    state.contentBlockIndex += 1
    state.contentBlockOpen = false
    state.thinkingBlockOpen = false
  }

  for (const block of response.content) {
    const index = state.contentBlockIndex
    events.push({ type: "content_block_start", index, content_block: emptyStreamBlock(block) })

    if (block.type === "text") {
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      })
    } else if (block.type === "thinking") {
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: block.thinking },
      })
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      events.push({
        type: "content_block_delta",
        index,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify(block.input),
        },
      })
    }

    events.push({ type: "content_block_stop", index })
    state.contentBlockIndex += 1
  }

  events.push({
    type: "message_delta",
    delta: {
      stop_reason: response.stop_reason,
      stop_sequence: response.stop_sequence,
    },
    usage: response.usage,
  })
  events.push({ type: "message_stop" })
  return events
}

type ClaudeStreamEventWriter = (
  event: ClaudeStreamEventData,
) => Promise<void>

const createQueuedClaudeStreamWriter = (
  write: ClaudeStreamEventWriter,
): ClaudeStreamEventWriter => {
  let pending = Promise.resolve()

  return (event) => {
    pending = pending.then(() => write(event))
    return pending
  }
}

const writeClaudeStreamEvents = async (
  events: Array<ClaudeStreamEventData>,
  writeEvent: ClaudeStreamEventWriter,
): Promise<void> => {
  for (const event of events) {
    await writeEvent(event)
  }
}

// translateToOpenAI shapes Claude chat-route history only for a request that can
// reach nothing but /chat/completions. When createChatCompletions may retry an
// unsupported_api_for_model failure on /responses, it resends the same translated
// payload, so that history keeps its original roles and carries no chat marks.
const translationEndpoint = (config: ProxyEnv["Variables"]["config"], model: string) => {
  const selection = selectCopilotEndpoint(config, normalizeCopilotModelId(model))
  return selection.endpoint && !selection.responsesFallback ? selection.endpoint : undefined
}

// upstreamModel is the model admission routed and validated; execution never routes the client's
// name again, so a catalog refreshed during admission cannot send it somewhere else.
const handleClaudeMessageRequest = async (
  config: ProxyEnv["Variables"]["config"],
  receivedPayload: ClaudeMessagesPayload,
  upstreamModel: string,
  initiator: "agent" | "user",
  requestSignal: AbortSignal | undefined,
  requestId: string,
  writeEvent?: ClaudeStreamEventWriter,
  requestHeaders?: Headers,
): Promise<ClaudeResponse | undefined> => {
  if (shouldUseNativeMessages(config, upstreamModel)) {
    return handleNativeMessages(
      config,
      { ...receivedPayload, model: upstreamModel },
      { requestId, initiator, signal: requestSignal, headers: requestHeaders },
      writeEvent,
    )
  }

  // Tools defined by value in a system message join tools[] before anything reads the tool list:
  // WebSearch detection, the name mapper, translation and the search limit.
  const claudePayload = foldClaudeToolChanges(receivedPayload)
  const shouldLetModelDecideWebSearch = hasClaudeWebSearch(claudePayload)
  // Each call is a search only when the tool it names is one, so a client tool that shares a
  // search name reaches the client.
  const searchResolver = createWebSearchResolver(claudePayload.tools)
  const decisionPayload =
    shouldLetModelDecideWebSearch ?
      prepareClaudeWebSearchDecisionPayload(claudePayload)
    : claudePayload
  const toolNameMapper = createClaudeToolNameMapper(decisionPayload.tools, {
    ...getToolNameMapperOptionsForModel(upstreamModel),
  })
  // An admitted upstream ID is exposed or a slot, so translation routes it to itself.
  const openAIPayload = translateToOpenAI(
    { ...decisionPayload, model: upstreamModel },
    undefined,
    toolNameMapper,
    { endpoint: translationEndpoint(config, upstreamModel), upstreamModel },
  )
  // Stream the preamble while waiting for a search call or terminal; an earlier ordinary tool does not rule search out.
  const canStreamWebSearchDecision = shouldLetModelDecideWebSearch && !!writeEvent
  if (shouldLetModelDecideWebSearch && !canStreamWebSearchDecision) {
    openAIPayload.stream = false
  }

  const response = await createChatCompletions(config, openAIPayload, {
    client: "claude",
    initiator,
    requestedModel: claudePayload.model,
    requestedThinkEffort: getClaudeRequestedThinkEffort(claudePayload),
    requestedThinking: getClaudeRequestedThinking(claudePayload),
    requestId,
    signal: requestSignal,
    timeoutMs: config.upstreamTimeoutMs,
  })

  // Streamed decision pass: classify the turn, then either replay the buffered
  // chunks and keep streaming, or hand the accumulated response to the bridge
  // path below exactly as the non-streaming route would have.
  let decidedResponse: ChatCompletionResponse | undefined
  let bufferedChunks: Array<ChatCompletionChunk> = []
  let remainingStream: AsyncIterable<ChatStreamEvent> | undefined
  // Shared with the streaming tail so block indices stay monotonic across a
  // decision pass that streamed some content before a search was detected.
  const streamState: ClaudeStreamState = {
    messageStartSent: false,
    contentBlockIndex: 0,
    contentBlockOpen: false,
    thinkingBlockOpen: false,
    toolCalls: {},
  }
  let streamedBeforeDecision = false
  let preambleText = ""
  let preambleThinking = ""

  if (canStreamWebSearchDecision && !isNonStreamingResponse(response)) {
    const { decision, rest, alreadyStreamed, streamedText, streamedThinking } =
      await resolveWebSearchStreamDecision(
        response,
        toolNameMapper,
        searchResolver.isSearch,
        // Emit while classifying so a turn that never searches streams in real
        // time. Copilot often writes a preamble before calling a tool, so the
        // classifier cannot treat text as proof that no search is coming.
        async (chunk) => {
          await writeClaudeStreamEvents(
            translateChunkToClaudeEvents(chunk, streamState, toolNameMapper),
            writeEvent!,
          )
        },
      )
    streamedBeforeDecision = alreadyStreamed
    preambleText = streamedText
    preambleThinking = streamedThinking
    if (decision.kind === "webSearch") {
      decidedResponse = decision.response
    } else {
      bufferedChunks = decision.buffered
      remainingStream = rest
    }
  }

  const effectiveResponse = decidedResponse ?? response

  if (isNonStreamingResponse(effectiveResponse)) {
    const webSearchToolCalls = shouldLetModelDecideWebSearch ?
      getClaudeWebSearchToolCallsFromChatResponse(effectiveResponse, toolNameMapper, searchResolver)
    : []
    let claudeResponse: ClaudeResponse

    if (webSearchToolCalls.length > 0) {
      const searches = await runClaudeWebSearches(
        config,
        claudePayload,
        webSearchToolCalls.map(({ query, tool }) => ({ query, tool })),
        { requestId, signal: requestSignal, timeoutMs: config.upstreamTimeoutMs },
      )
      const searchResponse = createClaudeWebSearchResponse(searches)
      const searchCallIds = new Set(webSearchToolCalls.map((call) => call.toolCall.id))
      // The decision pass's tokens count toward the search turn's usage.
      const decisionUsage = translateToClaude(effectiveResponse, toolNameMapper).usage
      searchResponse.usage.input_tokens += decisionUsage.input_tokens
      searchResponse.usage.output_tokens += decisionUsage.output_tokens
      if (decisionUsage.cache_read_input_tokens !== undefined) {
        searchResponse.usage.cache_read_input_tokens =
          (searchResponse.usage.cache_read_input_tokens ?? 0) + decisionUsage.cache_read_input_tokens
      }

      // Other tool calls from this turn go back to the client to run, beside the search blocks.
      const siblingResponse = translateToClaude(
        {
          ...effectiveResponse,
          choices: effectiveResponse.choices.map((choice) => ({
            ...choice,
            message: {
              ...choice.message,
              tool_calls: choice.message.tool_calls?.filter((call) => !searchCallIds.has(call.id)),
            },
          })),
        },
        toolNameMapper,
      )
      const siblingTools = siblingResponse.content.filter((block) => block.type === "tool_use")

      if (siblingTools.length > 0) {
        claudeResponse = {
          ...siblingResponse,
          content: [
            ...(streamedBeforeDecision ? [] : siblingResponse.content.filter((block) => block.type !== "tool_use")),
            ...searchResponse.content,
            ...siblingTools,
          ],
          stop_reason: "tool_use",
          usage: searchResponse.usage,
        }
      } else if (searches.every((search) => search.results.length === 0)) {
        claudeResponse = searchResponse
      } else {
        const finalResponse = await createChatCompletions(
          config,
          createFinalWebSearchPayload(openAIPayload, searches, toolNameMapper, searchResolver.isSearch),
          {
            client: "claude",
            // The final pass after a search is the relay's own, whoever started the request.
            initiator: "agent",
            requestedModel: claudePayload.model,
            requestedThinkEffort: getClaudeRequestedThinkEffort(claudePayload),
            requestedThinking: getClaudeRequestedThinking(claudePayload),
            requestId,
            signal: requestSignal,
            timeoutMs: config.upstreamTimeoutMs,
          },
        )

        if (!isNonStreamingResponse(finalResponse)) {
          throw new HTTPError(
            "Claude web search final answer request unexpectedly streamed",
            new Response("Claude web search final answer request unexpectedly streamed", {
              status: 502,
              headers: { "content-type": "text/plain" },
            }),
          )
        }

        claudeResponse = mergeWebSearchAndFinalResponse(
          searchResponse,
          translateToClaude(finalResponse, toolNameMapper),
        )
      }
    } else {
      claudeResponse = translateToClaude(effectiveResponse, toolNameMapper)

      // The preamble already streamed live; send only what follows it.
      if (streamedBeforeDecision) {
        claudeResponse.content = claudeResponse.content.flatMap((block): ClaudeAssistantContentBlock[] => {
          if (block.type === "text") {
            const text = block.text.slice(preambleText.length)
            preambleText = ""
            return text ? [{ ...block, text }] : []
          }

          if (block.type === "thinking") {
            const thinking = block.thinking.slice(preambleThinking.length)
            preambleThinking = ""
            return thinking ? [{ ...block, thinking }] : []
          }

          return [block]
        })
      }
    }

    if (writeEvent) {
      await writeClaudeStreamEvents(
        // When the decision pass already streamed a preamble, the message is
        // open and its early block indices are spent. Continue it instead of
        // starting a second one, which would leave the client with two
        // message_start events and colliding indices.
        streamedBeforeDecision ?
          continuationEventsFromClaudeResponse(claudeResponse, streamState)
        : eventsFromClaudeResponse(claudeResponse),
        writeEvent,
      )
      return undefined
    }

    return claudeResponse
  }

  // Only reachable when the decision pass was forced non-streaming and came back
  // streamed anyway. A streamed decision that found no search falls through to
  // the normal streaming path below with its buffered chunks.
  if (shouldLetModelDecideWebSearch && !canStreamWebSearchDecision) {
    throw new HTTPError(
      "Claude web search model-decision request unexpectedly streamed",
      new Response("Claude web search model-decision request unexpectedly streamed", {
        status: 502,
        headers: { "content-type": "text/plain" },
      }),
    )
  }

  if (!writeEvent) {
    throw new HTTPError(
      "Claude non-streaming request unexpectedly streamed",
      new Response("Claude non-streaming request unexpectedly streamed", {
        status: 502,
        headers: { "content-type": "text/plain" },
      }),
    )
  }

  // Chunks consumed while classifying the turn, replayed in order so the client
  // sees an unbroken stream.
  for (const chunk of bufferedChunks) {
    await writeClaudeStreamEvents(
      translateChunkToClaudeEvents(chunk, streamState, toolNameMapper),
      writeEvent,
    )
  }

  // Past the isNonStreamingResponse guard, so this is the streamed form. Either
  // the remainder left by the decision classifier, or the whole stream when the
  // turn never advertised WebSearch.
  const upstreamStream = remainingStream ?? effectiveResponse

  for await (const rawEvent of upstreamStream) {
    if (isChatStreamDone(rawEvent)) {
      break
    }

    if (isEmptyChatStreamEvent(rawEvent)) {
      continue
    }

    const chunk = readChatChunk(rawEvent)

    await writeClaudeStreamEvents(
      translateChunkToClaudeEvents(
        chunk,
        streamState,
        toolNameMapper,
      ),
      writeEvent,
    )
  }

  return undefined
}

claudeRoutes.get("/models", (c) =>
  c.json({
    object: "list",
    data: getSlotModelIds().map((id) => {
      const limits = getCachedCopilotModel(c.get("config"), id)?.limits
      return {
        id,
        object: "model",
        created: 0,
        owned_by: "github-copilot",
        ...(limits && {
          context_window: limits.max_context_window_tokens,
          max_input_tokens: limits.max_prompt_tokens,
          max_tokens: limits.max_output_tokens,
        }),
      }
    }),
  }),
)

claudeRoutes.post("/messages", async (c) => {
  const config = c.get("config")
  const requestId = c.get("requestId")
  const receivedPayload = await c.req.json<ClaudeMessagesPayload>()
  // Decided before the billing line is removed, because that line marks a subagent's requests.
  // The relay's own model probe marks itself in-process, where no client can.
  const initiator = c.env?.relayProbe === true ? "agent" : getClaudeRequestInitiator(receivedPayload)
  // Every route reads the system prompt without Claude Code's billing line.
  const claudePayload = removeBillingLine(receivedPayload)
  const requestSignal = createCopilotRequestSignal(c.req.raw.signal)
  let upstreamModel = ""
  let optionalSlot = false
  try {
    // Rejects a malformed effort control with HTTP 400 before any other work.
    getRequestReasoningEffort(claudePayload)

    // One routing decision per request: the slot is chosen here and never again.
    const slot = routeModelSlot(claudePayload.model)
    optionalSlot = slot === "geminiModel" || slot === "grokModel"
    upstreamModel = slotModelId(slot)
    const validate = () => {
      if (shouldUseNativeMessages(config, upstreamModel)) {
        validateNativeMessages(claudePayload)
      } else {
        validateClaudeMessages(claudePayload.messages)
      }
    }

    validateClaudeMessages(claudePayload.messages, true)
    if (config.claudeUpstreamApi !== "auto") {
      validate()
    }

    // Discover, then pin, then select: every later pass reuses the capabilities that
    // admitted this request, and capability errors stay HTTP 400 before SSE opens.
    await ensureCopilotModelCatalog(config, upstreamModel, requestSignal)
    throwIfRequestAborted(requestSignal, config.upstreamTimeoutMs)
    pinCopilotModelCatalog(config)

    // Discovery can replace the catalog and so the slot's wire spelling; the slot itself stays. This
    // model is the one selected, validated and executed.
    upstreamModel = slotModelId(slot)
    const selection = requireCopilotEndpoint(config, upstreamModel)

    validate()

    // Validation only: each adapter resolves the effort it actually sends.
    if (selection.endpoint === "/v1/messages") {
      validateNativeModelEffort(config, upstreamModel, claudePayload)
    } else {
      resolveModelReasoningEffort(config, upstreamModel, getClaudeTurnEffort(claudePayload).requested)
    }
  } catch (error) {
    if (!(error instanceof HTTPError)) {
      throw error
    }

    c.set("requestErrorMessage", error.message)
    const trace = c.get("requestTrace")
    if (error.response.status === 400 && trace?.manifest.exchanges.length === 0) {
      trace.recordFailure("local-validation")
    }

    log.error(`request_id=${requestId} ${error.message}`)
    // Decoded error bytes need fresh framing and must survive upstream-body cleanup.
    if (optionalSlot && error instanceof ModelCapabilityError) {
      return modelErrorResponse(upstreamModel, await error.response.text(), error.response)
    }

    return new Response(await error.response.arrayBuffer(), {
      status: error.response.status,
      statusText: error.response.statusText,
      headers: errorHeaders(error.response),
    })
  }

  if (claudePayload.stream) {
    const trace = c.get("requestTrace")
    trace?.deferHandler()
    return streamSSE(c, async (stream) => {
      const streamStarted = performance.now()
      const writeEvent = createQueuedClaudeStreamWriter((event) =>
        stream.writeSSE({
          event: event.type,
          data: JSON.stringify(event),
        }),
      )

      try {
        await handleClaudeMessageRequest(
          config,
          claudePayload,
          upstreamModel,
          initiator,
          requestSignal,
          requestId,
          writeEvent,
          c.req.raw.headers,
        )
      } catch (error) {
        log.error(`request_id=${requestId} Error during Claude stream request:`, error)
        if (error instanceof UpstreamToolInputError) {
          trace?.recordFailure("invalid-tool-input")
        }

        const errorEvent = translateErrorToClaudeErrorEvent(error)
        if (errorEvent.type === "error") {
          if (optionalSlot) {
            errorEvent.error.message += ` (model=${safeModelLabel(upstreamModel)})`
          }

          errorEvent.error.message += ` (request_id=${requestId})`
        }

        await writeEvent(errorEvent)
      } finally {
        trace?.handlerSettled()
        log.info(
          `request_id=${requestId} stream completed ${Math.round(performance.now() - streamStarted)}ms`,
        )
      }
    })
  }

  try {
    return c.json(await handleClaudeMessageRequest(
      config,
      claudePayload,
      upstreamModel,
      initiator,
      requestSignal,
      requestId,
      undefined,
      c.req.raw.headers,
    ))
  } catch (error) {
    if (error instanceof ProxyNotImplementedError) {
      c.set("requestErrorMessage", error.message)
      return c.json(
        { error: { type: error.name, message: error.message } },
        501,
      )
    }

    if (error instanceof HTTPError) {
      if (error instanceof UpstreamToolInputError) {
        c.get("requestTrace")?.recordFailure("invalid-tool-input")
      }

      const text = await error.response.text().catch(() => "")
      c.set("requestErrorMessage", error.detail ?? text.slice(0, 240))
      if (optionalSlot) {
        return modelErrorResponse(upstreamModel, text, error.response)
      }

      return new Response(text, {
        status: error.response.status,
        headers: {
          "content-type":
            error.response.headers.get("content-type") ?? "application/json",
        },
      })
    }

    if (optionalSlot) {
      c.set("requestErrorModel", safeModelLabel(upstreamModel))
    }

    throw error
  }
})

claudeRoutes.post("/messages/count_tokens", async (c) => {
  try {
    const claudeBeta = c.req.header("claude-beta")
    // Count the system prompt the routes send, without Claude Code's billing line.
    const claudePayload = removeBillingLine(await c.req.json<ClaudeMessagesPayload>())
    const routedModel = slotModelId(routeModelSlot(claudePayload.model))
    const nativeRoute = shouldUseNativeMessages(c.get("config"), routedModel)
    // Validate the messages as the selected route would, before reading them, so a malformed
    // message or tool definition is a 400 rather than a failed count.
    validateClaudeMessages(claudePayload.messages, nativeRoute)
    const routePayload =
      nativeRoute ?
        {
          ...claudePayload,
          // Controls affect native execution, not local advisory token counting.
          // Copy only system messages; real Messages requests retain their controls.
          messages: claudePayload.messages.map((message) => {
            if (message.role !== "system") {
              return message
            }

            const { output_config: _outputConfig, clear_at: _clearAt, ...textMessage } = message
            return textMessage
          }),
        }
      : claudePayload
    // Count the tools the route sends, tools defined by value included.
    const countPayload = foldClaudeToolChanges(routePayload)
    // Count what the selected route sends, including reminder turns on the Claude chat route.
    const openAIPayload = translateToOpenAI(countPayload, undefined, undefined, {
      endpoint: translationEndpoint(c.get("config"), routedModel),
      upstreamModel: routedModel,
    })
    const upstreamModel = getCachedCopilotModel(c.get("config"), openAIPayload.model)
    const hasDiscoveredTokenizer =
      upstreamModel?.tokenizer !== undefined && isSupportedTokenizer(upstreamModel.tokenizer)
    // The routed model names the count, so an extra Claude model gets the Claude multiplier and an
    // extra model's own tokenizer loads at its first count.
    const selectedModel = createTokenCountModel(
      openAIPayload.model,
      hasDiscoveredTokenizer ? upstreamModel?.tokenizer : undefined,
    )

    const tokenCount = await getTokenCount(openAIPayload, selectedModel)
    const effectiveModelId = selectedModel.id

    // Claude Code already accounts for MCP tool payloads differently. For
    // non-MCP local tools, add a small Claude-family overhead to avoid
    // under-reporting context use in the UI.
    if (countPayload.tools && countPayload.tools.length > 0) {
      let hasMcpTools = false
      if (claudeBeta?.startsWith("claude-code")) {
        hasMcpTools = countPayload.tools.some((tool) =>
          tool.name.startsWith("mcp__"),
        )
      }

      if (!hasDiscoveredTokenizer && !hasMcpTools && effectiveModelId.startsWith("claude")) {
        tokenCount.input += 346
      }
    }

    const multiplier =
      !hasDiscoveredTokenizer && effectiveModelId.startsWith("claude") ? 1.15 : 1
    const finalTokenCount = Math.round(
      (tokenCount.input + tokenCount.output) * multiplier,
    )

    return c.json({ input_tokens: Math.max(1, finalTokenCount) })
  } catch (error) {
    log.error("Error counting tokens:", error)
    if (error instanceof HTTPError) {
      c.set("requestErrorMessage", error.message)
      return error.response
    }

    return c.json({ input_tokens: 1 })
  }
})

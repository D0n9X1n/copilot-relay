// Claude Code route surface: /v1/messages, /v1/messages/count_tokens, and /v1/models.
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
  describeThinkingReplay,
  requestedOutputSchema,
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
import { isEncoding } from "~/lib/bpe"
import { claudeUpstreamPolicy, type ProxyConfig, type RelayContext } from "~/lib/config"
import { HTTPError, ProxyNotImplementedError } from "~/lib/error"
import { formatEvent, streamText } from "~/lib/event-stream"
import { log } from "~/lib/log"
import { terminalText } from "~/lib/terminal"
import { getRequestReasoningEffort, getSelectedModelIds, isClaudeModelId, normalizeCopilotModelId, refusedModelField, routeModelId } from "~/lib/models"
import { claudeSessionId, getClaudeTurnEffort, UpstreamToolInputError } from "~/claude/utils"
import { getTokenCount, type TokenizerModel } from "~/lib/tokenizer"
import type { ChatCompletionChunk, ChatCompletionResponse } from "~/copilot/types"
import { createChatCompletions, withOutputSchemaInstruction } from "~/copilot/chat"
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

// The native count's copy of output_config: the same value with format removed when it is a plain
// object, and the value itself otherwise.
const withoutOutputFormat = (outputConfig: ClaudeMessagesPayload["output_config"]): ClaudeMessagesPayload["output_config"] => {
  if (typeof outputConfig !== "object" || outputConfig === null || Array.isArray(outputConfig) || !("format" in outputConfig)) {
    return outputConfig
  }

  const { format: _format, ...rest } = outputConfig
  return rest
}

const createTokenCountModel = (modelId: string, tokenizer = "o200k_base"): TokenizerModel => ({
  capabilities: { tokenizer },
  id: modelId,
})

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

const writeClaudeStreamEvents = async (
  events: Array<ClaudeStreamEventData>,
  writeEvent: ClaudeStreamEventWriter,
): Promise<void> => {
  for (const event of events) {
    await writeEvent(event)
  }
}

// Use the same route decision for inference and local token counting. Chat-only hints
// disappear in the Responses serializer; role changes, in contrast, would survive a retry.
const translationOptions = (config: ProxyConfig, upstreamModel: string) => ({
  ...selectCopilotEndpoint(config, normalizeCopilotModelId(upstreamModel)),
  upstreamModel,
})

const unexpectedStream = (request: string): HTTPError => {
  const message = `Claude ${request} request unexpectedly streamed`
  return new HTTPError(message, new Response(message, { status: 502, headers: { "content-type": "text/plain" } }))
}

const newStreamState = (): ClaudeStreamState => ({
  messageStartSent: false,
  contentBlockIndex: 0,
  contentBlockOpen: false,
  thinkingBlockOpen: false,
  toolCalls: {},
})

const writeChatStream = async (
  stream: AsyncIterable<ChatStreamEvent>,
  state: ClaudeStreamState,
  toolNameMapper: ReturnType<typeof createClaudeToolNameMapper>,
  writeEvent: ClaudeStreamEventWriter,
): Promise<void> => {
  for await (const event of stream) {
    if (isChatStreamDone(event)) {
      return
    }

    if (!isEmptyChatStreamEvent(event)) {
      await writeClaudeStreamEvents(translateChunkToClaudeEvents(readChatChunk(event), state, toolNameMapper), writeEvent)
    }
  }
}

// Answers a turn that cannot search with Copilot's reply as it is.
const deliverReply = async (
  response: Awaited<ReturnType<typeof createChatCompletions>>,
  toolNameMapper: ReturnType<typeof createClaudeToolNameMapper>,
  writeEvent: ClaudeStreamEventWriter | undefined,
): Promise<ClaudeResponse | undefined> => {
  if (!isNonStreamingResponse(response)) {
    if (!writeEvent) {
      throw unexpectedStream("non-streaming")
    }

    await writeChatStream(response, newStreamState(), toolNameMapper, writeEvent)
    return undefined
  }

  const claudeResponse = translateToClaude(response, toolNameMapper)
  if (!writeEvent) {
    return claudeResponse
  }

  await writeClaudeStreamEvents(eventsFromClaudeResponse(claudeResponse), writeEvent)
  return undefined
}

// upstreamModel is the model admission routed and validated; execution never routes the client's
// name again, so a catalog refreshed during admission cannot send it somewhere else.
const handleClaudeMessageRequest = async (
  config: ProxyConfig,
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
      { requestId, initiator, signal: requestSignal, headers: requestHeaders, requestedModel: receivedPayload.model },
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
  // Pass the admitted ID directly; translation must not route it a second time.
  const openAIPayload = translateToOpenAI(
    { ...decisionPayload, model: upstreamModel },
    undefined,
    toolNameMapper,
    translationOptions(config, upstreamModel),
  )
  // Stream the preamble while waiting for a search call or terminal; an earlier ordinary tool does not rule search out.
  if (shouldLetModelDecideWebSearch && !writeEvent) {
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

  if (!shouldLetModelDecideWebSearch) {
    // Not awaited: a suspended call keeps its arguments, and a reply can stream for minutes, so this
    // call ends here and lets go of the conversation. A turn that can search may need it again.
    return deliverReply(response, toolNameMapper, writeEvent)
  }

  // Streamed decision pass: classify the turn, then either replay the buffered
  // chunks and keep streaming, or hand the accumulated response to the bridge
  // path below exactly as the non-streaming route would have.
  let decidedResponse: ChatCompletionResponse | undefined
  let bufferedChunks: Array<ChatCompletionChunk> = []
  let remainingStream: AsyncIterable<ChatStreamEvent> | undefined
  // Shared with the streaming tail so block indices stay monotonic across a
  // decision pass that streamed some content before a search was detected.
  const streamState = newStreamState()
  let streamedBeforeDecision = false
  let preambleText = ""
  let preambleThinking = ""

  if (writeEvent && !isNonStreamingResponse(response)) {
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
            writeEvent,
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
    const webSearchToolCalls = getClaudeWebSearchToolCallsFromChatResponse(effectiveResponse, toolNameMapper, searchResolver, requestId)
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
          throw unexpectedStream("web search final answer")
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

  // Only reachable when the decision pass was forced non-streaming and came back streamed anyway.
  if (!writeEvent) {
    throw unexpectedStream("web search model-decision")
  }

  // The decision found no search: the chunks it read while deciding go out first, in order, then the
  // rest of the same stream.
  for (const chunk of bufferedChunks) {
    await writeClaudeStreamEvents(
      translateChunkToClaudeEvents(chunk, streamState, toolNameMapper),
      writeEvent,
    )
  }

  await writeChatStream(remainingStream ?? effectiveResponse, streamState, toolNameMapper, writeEvent)
  return undefined
}

const listModels = (c: RelayContext): Response =>
  Response.json({
    object: "list",
    data: getSelectedModelIds().map((id) => {
      const entry = getCachedCopilotModel(c.config, id)
      const limits = entry?.limits
      return {
        id,
        display_name: terminalText(entry?.name ?? "").trim() || id,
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
  })

const createMessage = async (c: RelayContext): Promise<Response> => {
  const { config, requestId, trace } = c
  const receivedPayload = await c.request.json() as ClaudeMessagesPayload
  // Decided before the billing line is removed, because that line marks a subagent's requests.
  // The relay's own model probe marks itself in-process, where no client can.
  const initiator = c.bindings.relayProbe === true ? "agent" : getClaudeRequestInitiator(receivedPayload)
  trace?.recordSession(claudeSessionId(receivedPayload.metadata?.user_id))
  // Every route reads the system prompt without Claude Code's billing line.
  let claudePayload = removeBillingLine(receivedPayload)
  const requestSignal = createCopilotRequestSignal(c.request.signal)
  let upstreamModel = ""
  try {
    // Rejects a malformed effort control with HTTP 400 before any other work.
    getRequestReasoningEffort(claudePayload)

    upstreamModel = routeModelId(claudePayload.model)
    const validate = () => {
      if (shouldUseNativeMessages(config, upstreamModel)) {
        validateNativeMessages(claudePayload)
      } else {
        validateClaudeMessages(claudePayload.messages)
        requestedOutputSchema(claudePayload)
      }
    }

    validateClaudeMessages(claudePayload.messages, true)
    const policy = claudeUpstreamPolicy(config)
    if (policy !== "auto") {
      validate()
    }

    // Discover, then pin, then select: every later pass reuses the capabilities that
    // admitted this request, and capability errors stay HTTP 400 before SSE opens.
    await ensureCopilotModelCatalog(config, upstreamModel, requestSignal)
    throwIfRequestAborted(requestSignal, config.upstreamTimeoutMs)
    pinCopilotModelCatalog(config)

    // Resolve against the admitted catalog. All inference passes receive this exact ID.
    upstreamModel = routeModelId(claudePayload.model)
    const selection = requireCopilotEndpoint(config, upstreamModel)

    validate()

    // Validation only: each adapter resolves the effort it actually sends.
    if (selection.endpoint === "/v1/messages") {
      validateNativeModelEffort(config, upstreamModel, claudePayload)
    } else {
      resolveModelReasoningEffort(config, upstreamModel, getClaudeTurnEffort(claudePayload).requested)
    }

    // Counts and labels only, so a refusal's error entry and capture show how earlier thinking was sent.
    trace?.recordRequestShape(describeThinkingReplay(claudePayload.messages, selection.endpoint, upstreamModel))
  } catch (error) {
    if (!(error instanceof HTTPError)) {
      throw error
    }

    c.errorMessage = error.message
    if (error.response.status === 400 && trace?.manifest.exchanges.length === 0) {
      trace.recordFailure("local-validation")
    }

    log.error(`request_id=${requestId} ${error.message}${refusedModelField(error, claudePayload.model)}`)
    // Decoded error bytes need fresh framing and must survive upstream-body cleanup.
    const headers = new Headers()
    for (const name of ["content-type", "retry-after", "x-request-id", "x-github-request-id", "x-copilot-service-request-id"]) {
      const value = error.response.headers.get(name)
      if (value !== null) {
        headers.set(name, value)
      }
    }

    return new Response(await error.response.arrayBuffer(), {
      status: error.response.status,
      statusText: error.response.statusText,
      headers,
    })
  }

  if (claudePayload.stream) {
    trace?.deferHandler()
    c.streamed = true
    return new Response(streamText(async (write) => {
      const streamStarted = performance.now()
      const writeEvent = async (event: ClaudeStreamEventData) => await write(formatEvent(event.type, event))

      // This callback lives as long as the stream. It hands the conversation over in a call that
      // returns at once and then forgets it, so the memory can be freed as soon as Copilot has it.
      const startReply = () => {
        const conversation = claudePayload
        claudePayload = { model: conversation.model, max_tokens: 0, messages: [] }
        return handleClaudeMessageRequest(
          config,
          conversation,
          upstreamModel,
          initiator,
          requestSignal,
          requestId,
          writeEvent,
          c.request.headers,
        )
      }

      try {
        await startReply()
      } catch (error) {
        log.error(`request_id=${requestId} Error during Claude stream request:`, error)
        if (error instanceof UpstreamToolInputError) {
          trace?.recordFailure("invalid-tool-input")
        }

        const errorEvent = translateErrorToClaudeErrorEvent(error)
        if (errorEvent.type === "error") {
          errorEvent.error.message += ` (request_id=${requestId})`
        }

        await writeEvent(errorEvent)
      } finally {
        trace?.handlerSettled()
        log.info(
          `request_id=${requestId} stream completed ${Math.round(performance.now() - streamStarted)}ms`,
        )
      }
    }), {
      headers: {
        "cache-control": "no-cache",
        connection: "keep-alive",
        "content-type": "text/event-stream",
        "transfer-encoding": "chunked",
      },
    })
  }

  try {
    return Response.json(await handleClaudeMessageRequest(
      config,
      claudePayload,
      upstreamModel,
      initiator,
      requestSignal,
      requestId,
      undefined,
      c.request.headers,
    ))
  } catch (error) {
    if (error instanceof ProxyNotImplementedError) {
      c.errorMessage = error.message
      return Response.json({ error: { type: error.name, message: error.message } }, { status: 501 })
    }

    if (error instanceof HTTPError) {
      if (error instanceof UpstreamToolInputError) {
        trace?.recordFailure("invalid-tool-input")
      }

      const text = await error.response.text().catch(() => "")
      c.errorMessage = error.detail ?? text.slice(0, 240)
      return new Response(text, {
        status: error.response.status,
        headers: {
          "content-type":
            error.response.headers.get("content-type") ?? "application/json",
        },
      })
    }

    throw error
  }
}

const countTokens = async (c: RelayContext): Promise<Response> => {
  let requestedModel: unknown
  try {
    const claudeBeta = c.request.headers.get("claude-beta")
    // Count the system prompt the routes send, without Claude Code's billing line.
    const claudePayload = removeBillingLine(await c.request.json() as ClaudeMessagesPayload)
    requestedModel = claudePayload.model
    const routedModel = routeModelId(claudePayload.model)
    const nativeRoute = shouldUseNativeMessages(c.config, routedModel)
    // Validate the messages as the selected route would, before reading them, so a malformed
    // message or tool definition is a 400 rather than a failed count.
    validateClaudeMessages(claudePayload.messages, nativeRoute)
    const routePayload =
      nativeRoute ?
        {
          ...claudePayload,
          // The native route forwards output_config as is; its format adds no message to count. Only a
          // plain object loses it, so any other shape is still judged as the request would be.
          output_config: withoutOutputFormat(claudePayload.output_config),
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
    // Count what the selected route sends: reminder turns on the Claude chat route and, on a
    // translated route, the closing schema instruction.
    const openAIPayload = withOutputSchemaInstruction(
      translateToOpenAI(countPayload, undefined, undefined, translationOptions(c.config, routedModel)),
    )
    const upstreamModel = getCachedCopilotModel(c.config, openAIPayload.model)
    const hasDiscoveredTokenizer =
      upstreamModel?.tokenizer !== undefined && isEncoding(upstreamModel.tokenizer)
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

      if (!hasDiscoveredTokenizer && !hasMcpTools && isClaudeModelId(effectiveModelId)) {
        tokenCount.input += 346
      }
    }

    const multiplier =
      !hasDiscoveredTokenizer && isClaudeModelId(effectiveModelId) ? 1.15 : 1
    const finalTokenCount = Math.round(
      (tokenCount.input + tokenCount.output) * multiplier,
    )

    return Response.json({ input_tokens: Math.max(1, finalTokenCount) })
  } catch (error) {
    log.error(`request_id=${c.requestId} Error counting tokens:${refusedModelField(error, requestedModel)}`, error)
    c.trace?.recordFailure(error instanceof HTTPError ? "local-validation" : "internal-error")
    if (error instanceof HTTPError) {
      c.errorMessage = error.message
      return error.response
    }

    return Response.json({ input_tokens: 1 })
  }
}

export const claudeRoutes = { listModels, createMessage, countTokens }

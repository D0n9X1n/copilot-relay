// Internal conversion between Copilot Responses API payloads and chat-completion-like results.
import { createHash, randomUUID } from "node:crypto"

import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  ContentPart,
  Message,
  Tool,
} from "~/copilot/types"

import { HTTPError } from "~/lib/error"
import { flatText } from "~/lib/flat-text"
import { sanitizeUserIdentifier } from "./chat-payload"
import { normalizeResponsesToolSchema } from "./tool-schema"

interface ResponseStreamEventMessage {
  data?: string
  event?: string
}

export interface ResponsesApiResponse {
  id: string
  created_at: number
  model: string
  status?: string
  output: Array<ResponsesOutputItem>
  reasoning?: ResponsesReasoningSummaryContainer | null
  usage?: {
    input_tokens: number
    input_tokens_details?: {
      cached_tokens?: number
    }
    output_tokens: number
    output_tokens_details?: {
      reasoning_tokens?: number
    }
    total_tokens: number
  }
  incomplete_details?: {
    reason?: string | null
  } | null
}

export type ResponsesReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"

type ResponsesInput = string | Array<ResponsesInputItem>

type ResponsesInputItem =
  | ResponsesMessageInput
  | ResponsesFunctionCallInput
  | ResponsesFunctionCallOutputInput

type ResponsesMessageInput = {
  role: "user" | "assistant" | "system" | "developer"
  content: string | Array<ResponsesInputContentPart>
}

type ResponsesInputContentPart =
  | {
      type: "input_text"
      text: string
    }
  | {
      type: "input_image"
      image_url: string
      detail: "low" | "high" | "auto"
    }

type ResponsesFunctionCallInput = {
  type: "function_call"
  call_id: string
  name: string
  arguments: string
}

// An item of function_call_output.output. Unlike ResponsesInputContentPart, an image carries no
// detail; see translateToolOutputPart.
type ResponsesToolOutputPart =
  | {
      type: "input_text"
      text: string
    }
  | {
      type: "input_image"
      image_url: string
    }

type ResponsesFunctionCallOutputInput = {
  type: "function_call_output"
  call_id: string
  // A plain string unless the tool result holds an image; see translateToolOutput.
  output: string | Array<ResponsesToolOutputPart>
}

type ResponsesToolChoice =
  | "none"
  | "auto"
  | "required"
  | { type: "function"; name: string }

export interface ResponsesRequestPayload {
  model: string
  input: ResponsesInput
  stream?: boolean | null
  max_output_tokens?: number | null
  temperature?: number | null
  top_p?: number | null
  user?: string | null
  prompt_cache_key?: string | null
  reasoning?: {
    effort: ResponsesReasoningEffort
  }
  tools?: Array<ResponsesTool>
  tool_choice?: ResponsesToolChoice | null
  text?: {
    format:
      | { type: "json_object" }
      | { type: "json_schema"; name: string; strict: boolean; schema: Record<string, unknown> }
  }
}

interface ResponsesTool {
  type: "function"
  name: string
  description?: string
  parameters: Record<string, unknown>
  strict: false
}

type ResponsesOutputItem =
  | ResponsesMessageOutputItem
  | ResponsesFunctionCallOutputItem
  | ResponsesReasoningOutputItem

interface ResponsesMessageOutputItem {
  type: "message"
  role: "assistant"
  content: Array<ResponsesMessageContentPart>
}

interface ResponsesMessageContentPart {
  type: "output_text" | "refusal"
  text: string
}

interface ResponsesFunctionCallOutputItem {
  type: "function_call"
  call_id: string
  name: string
  arguments: string
}

interface ResponsesReasoningOutputItem {
  type: "reasoning"
  summary?: ResponsesReasoningSummary
}

type ResponsesReasoningSummary =
  | string
  | Array<ResponsesReasoningSummaryPart>
  | null

type ResponsesReasoningSummaryPart = {
  type?: string
  text?: string
}

interface ResponsesReasoningSummaryContainer {
  summary?: ResponsesReasoningSummary
}

interface ResponsesStreamEnvelope {
  type: string
  response?: {
    id: string
    created_at: number
    model: string
    usage?: ResponsesApiResponse["usage"]
    output?: Array<ResponsesOutputItem>
    reasoning?: ResponsesReasoningSummaryContainer | null
    incomplete_details?: ResponsesApiResponse["incomplete_details"]
    status?: string
  }
  item?:
    | Partial<ResponsesMessageOutputItem>
    | Partial<ResponsesFunctionCallOutputItem>
    | Partial<ResponsesReasoningOutputItem>
  output_index?: number
  delta?: string
  text?: string
  arguments?: string
}

interface ResponseTranslationState {
  responseId: string
  createdAt: number
  model: string
  started: boolean
  reasoningTextSent: boolean
  outputTextByIndex: Record<number, string>
  toolArgumentsByIndex: Record<number, string>
  toolStartedByIndex: Record<number, boolean>
}

interface CreateChunkOptions {
  delta: ChatCompletionChunk["choices"][0]["delta"]
  finishReason?: ChatCompletionChunk["choices"][0]["finish_reason"]
  usage?: ChatCompletionChunk["usage"]
}

// Copilot /responses refuses a max_output_tokens below this, with HTTP 400. Clients send less to
// probe a model, as the Claude Code app does with max_tokens 1.
const minResponsesOutputTokens = 16

// A positive whole budget below the minimum is raised to it. Any other value is sent as it came, so
// an invalid one is still refused.
const responsesOutputTokens = (maxTokens: number | null | undefined): number | null | undefined =>
  typeof maxTokens === "number" && Number.isInteger(maxTokens) && maxTokens > 0 && maxTokens < minResponsesOutputTokens ?
      minResponsesOutputTokens
    : maxTokens

export function buildResponsesRequestPayload(
  payload: ChatCompletionsPayload,
  reasoningEffort: ResponsesReasoningEffort | undefined,
): ResponsesRequestPayload {
  // Responses API uses an `input` tree instead of chat `messages`, but the
  // rest of the bridge still reasons in chat-completion terms. Keep this as
  // the single boundary where chat payloads become Responses payloads.
  return {
    model: payload.model,
    input: translateMessagesToResponsesInput(payload.messages),
    stream: payload.stream,
    max_output_tokens: responsesOutputTokens(payload.max_tokens),
    temperature: payload.temperature,
    top_p: payload.top_p,
    user: sanitizeUserIdentifier(payload.user),
    // Affinity is a routing hint, not a guarantee that upstream will reuse the prefix.
    prompt_cache_key: deriveResponsesCacheKey(payload),
    tools: translateTools(payload.tools),
    tool_choice: translateToolChoice(payload.tool_choice),
    reasoning: reasoningEffort ? { effort: reasoningEffort } : undefined,
    text: responsesTextFormat(payload.response_format),
  }
}

// Responses carries a chat response_format as text.format, flattening a JSON schema's wrapper.
function responsesTextFormat(format: ChatCompletionsPayload["response_format"]) {
  if (format?.type === "json_object") {
    return { format: { type: "json_object" as const } }
  }

  if (format?.type === "json_schema") {
    return { format: { type: "json_schema" as const, ...format.json_schema } }
  }

  return undefined
}

function deriveResponsesCacheKey(
  payload: ChatCompletionsPayload,
): string | undefined {
  // Prefer the client-supplied conversation id (Claude Code sends a stable
  // metadata.user_id per session). Fall back to a hash of the system prompt so
  // even clients without a user id still route a stable prefix to one cache.
  // The 64-character limit applies to the wire user, not to the source of the digest.
  const user = payload.user
  if (user) {
    return flatText(`cr-${createHash("sha256").update(user).digest("hex").slice(0, 32)}`)
  }

  const systemPrompt = payload.messages.find((message) => message.role === "system")
  const systemText = getSystemPromptText(systemPrompt)

  if (!systemText) {
    return undefined
  }

  return flatText(`cr-sys-${createHash("sha256").update(systemText).digest("hex").slice(0, 32)}`)
}

function getSystemPromptText(systemPrompt: Message | undefined): string {
  if (typeof systemPrompt?.content === "string") {
    return systemPrompt.content
  }

  if (Array.isArray(systemPrompt?.content)) {
    return systemPrompt.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
  }

  return ""
}

export function translateResponsesToChatCompletion(
  response: ResponsesApiResponse,
): ChatCompletionResponse {
  if (response.status !== undefined && response.status !== "completed" && response.status !== "incomplete") {
    throw new HTTPError(
      "Upstream response did not complete",
      new Response(JSON.stringify({ error: { code: "upstream_response_failed" } }), { status: 502 }),
    )
  }

  if (
    response.status === "incomplete"
    && !["max_output_tokens", "content_filter"].includes(response.incomplete_details?.reason ?? "")
  ) {
    throw new HTTPError(
      "Upstream response incomplete",
      new Response(JSON.stringify({ error: { code: "upstream_response_incomplete" } }), { status: 502 }),
    )
  }

  const assistantMessages = response.output.filter(
    (item): item is ResponsesMessageOutputItem => item.type === "message",
  )
  const functionCalls = response.output.filter(
    (item): item is ResponsesFunctionCallOutputItem =>
      item.type === "function_call",
  )

  const content = assistantMessages
    .flatMap((item) => item.content)
    .filter((part) => part.type === "output_text")
    .map((part) => part.text)
    .join("")
  const reasoningText = getResponsesReasoningText(response)

  // Merge Responses output items back into one chat-completion choice so the
  // Claude translation layer can stay shared for /chat/completions and
  // /responses upstream calls.
  return {
    id: response.id,
    object: "chat.completion",
    created: response.created_at,
    model: response.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoningText && { reasoning_text: reasoningText }),
          ...(functionCalls.length > 0 && {
            tool_calls: functionCalls.map((toolCall) => ({
              id: toolCall.call_id,
              type: "function" as const,
              function: {
                name: toolCall.name,
                arguments: toolCall.arguments,
              },
            })),
          }),
        },
        logprobs: null,
        finish_reason: getFinishReason(response, functionCalls.length > 0),
      },
    ],
    usage: translateUsage(response.usage),
  }
}

export async function* translateResponsesStreamToChatCompletionStream(
  responseStream: AsyncIterable<ResponseStreamEventMessage>,
): AsyncGenerator<ResponseStreamEventMessage> {
  // Responses streams can send deltas, done snapshots, and a final completed
  // payload. Track emitted suffixes so chat clients do not receive duplicates.
  const state: ResponseTranslationState = {
    responseId: randomUUID(),
    createdAt: Math.floor(Date.now() / 1000),
    model: "",
    started: false,
    reasoningTextSent: false,
    outputTextByIndex: {},
    toolArgumentsByIndex: {},
    toolStartedByIndex: {},
  }

  let completed = false
  for await (const rawEvent of responseStream) {
    if (!rawEvent.data || rawEvent.data === "[DONE]") {
      continue
    }

    if (completed) {
      throw new Error("Copilot Responses stream emitted data after its terminal event.")
    }

    const event = JSON.parse(rawEvent.data) as ResponsesStreamEnvelope
    if (!event || typeof event.type !== "string" || event.type === "error"
      || event.type === "response.failed" || event.type === "response.cancelled") {
      throw new HTTPError(
        "Upstream response failed",
        new Response(JSON.stringify({
          error: { type: "api_error", code: "upstream_response_failed", message: "Upstream response failed." },
        }), { status: 502, headers: { "content-type": "application/json" } }),
      )
    }

    if (event.response) {
      state.responseId = event.response.id
      state.createdAt = event.response.created_at
      state.model = event.response.model
    }

    if (event.type === "response.output_item.added") {
      const chunk = handleOutputItemAdded(state, event)
      if (chunk) {
        yield chunk
      }

      continue
    }

    if (event.type === "response.output_item.done") {
      for (const chunk of handleOutputItemDone(state, event)) {
        yield chunk
      }

      continue
    }

    if (event.type === "response.reasoning_summary_text.delta") {
      if (event.delta) {
        yield createRoleChunk(state)
        yield createChunk(state, { delta: { reasoning_text: event.delta } })
        state.reasoningTextSent = true
      }

      continue
    }

    if (event.type === "response.output_text.delta") {
      const outputIndex = event.output_index ?? 0
      state.outputTextByIndex[outputIndex] = `${state.outputTextByIndex[outputIndex] ?? ""}${event.delta ?? ""}`
      yield createRoleChunk(state)
      yield createChunk(state, { delta: { content: event.delta } })
      continue
    }

    if (event.type === "response.output_text.done") {
      const outputIndex = event.output_index ?? 0
      const content = getMissingSuffix(
        state.outputTextByIndex[outputIndex] ?? "",
        event.text,
      )
      if (content) {
        state.outputTextByIndex[outputIndex] = `${state.outputTextByIndex[outputIndex] ?? ""}${content}`
        yield createRoleChunk(state)
        yield createChunk(state, { delta: { content } })
      }

      continue
    }

    if (event.type === "response.function_call_arguments.delta") {
      if (event.output_index === undefined) {
        continue
      }

      state.toolArgumentsByIndex[event.output_index] = `${state.toolArgumentsByIndex[event.output_index] ?? ""}${event.delta ?? ""}`
      yield createRoleChunk(state)
      yield createChunk(state, {
        delta: {
          tool_calls: [
            {
              index: event.output_index,
              type: "function",
              function: {
                arguments: event.delta ?? "",
              },
            },
          ],
        },
      })
      continue
    }

    if (event.type === "response.function_call_arguments.done") {
      if (event.output_index === undefined) {
        continue
      }

      const content = getMissingSuffix(
        state.toolArgumentsByIndex[event.output_index] ?? "",
        event.arguments,
      )
      if (content) {
        state.toolArgumentsByIndex[event.output_index] = `${state.toolArgumentsByIndex[event.output_index] ?? ""}${content}`
        yield createRoleChunk(state)
        yield createChunk(state, {
          delta: {
            tool_calls: [
              {
                index: event.output_index,
                type: "function",
                function: { arguments: content },
              },
            ],
          },
        })
      }

      continue
    }

    if (event.type === "response.completed" || event.type === "response.incomplete") {
      if (!event.response) {
        throw new Error("Upstream terminal event is missing its response.")
      }

      const completion = translateResponsesToChatCompletion({
        ...event.response,
        status: event.type === "response.incomplete" ? "incomplete" : event.response.status ?? "completed",
        output: event.response.output ?? [],
      })

      // The terminal snapshot can hold output whose deltas never arrived; replay emits
      // only what the stream has not sent yet.
      for (const [output_index, item] of (event.response.output ?? []).entries()) {
        if (item.type === "reasoning") {
          continue
        }

        for (const chunk of handleOutputItemDone(state, { type: "response.output_item.done", output_index, item })) {
          yield chunk
        }
      }

      const reasoningText = getResponsesReasoningText({
        output: event.response.output ?? [],
        reasoning: event.response.reasoning,
      })
      if (reasoningText && !state.reasoningTextSent) {
        yield createRoleChunk(state)
        yield createChunk(state, { delta: { reasoning_text: reasoningText } })
        state.reasoningTextSent = true
      }

      yield createChunk(
        {
          ...state,
          responseId: event.response.id,
          createdAt: event.response.created_at,
          model: event.response.model,
        },
        {
          delta: {},
          finishReason: completion.choices[0]?.finish_reason,
          usage: translateUsage(event.response.usage),
        },
      )
      completed = true
    }
  }

  if (!completed) {
    throw new Error("Copilot Responses stream ended without a terminal event.")
  }

  yield { data: "[DONE]" }
}

function handleOutputItemAdded(
  state: ResponseTranslationState,
  event: ResponsesStreamEnvelope,
): ResponseStreamEventMessage | undefined {
  if (event.item?.type === "message") {
    return createRoleChunk(state)
  }

  if (event.item?.type === "reasoning") {
    const reasoningText = getSummaryText(event.item.summary)
    if (!reasoningText) {
      return undefined
    }

    state.reasoningTextSent = true
    return createChunk(state, { delta: { reasoning_text: reasoningText } })
  }

  if (
    event.item?.type === "function_call"
    && event.output_index !== undefined
  ) {
    const initialArguments = event.item.arguments ?? ""
    state.started = true
    state.toolStartedByIndex[event.output_index] = true
    state.toolArgumentsByIndex[event.output_index] = initialArguments
    return createChunk(state, {
      delta: {
        role: "assistant",
        tool_calls: [
          {
            index: event.output_index,
            id: event.item.call_id,
            type: "function",
            function: {
              name: event.item.name,
              arguments: initialArguments,
            },
          },
        ],
      },
    })
  }

  return undefined
}

function handleOutputItemDone(
  state: ResponseTranslationState,
  event: ResponsesStreamEnvelope,
): Array<ResponseStreamEventMessage> {
  if (event.item?.type === "reasoning") {
    const reasoningText = getSummaryText(event.item.summary)
    if (!reasoningText || state.reasoningTextSent) {
      return []
    }

    state.reasoningTextSent = true
    return [createChunk(state, { delta: { reasoning_text: reasoningText } })]
  }

  if (event.item?.type === "message") {
    const outputIndex = event.output_index ?? 0
    const fullText = getMessageOutputText(event.item.content)
    const content = getMissingSuffix(
      state.outputTextByIndex[outputIndex] ?? "",
      fullText,
    )
    if (!content) {
      return []
    }

    state.outputTextByIndex[outputIndex] = `${state.outputTextByIndex[outputIndex] ?? ""}${content}`
    return [createRoleChunk(state), createChunk(state, { delta: { content } })]
  }

  if (
    event.item?.type === "function_call"
    && event.output_index !== undefined
  ) {
    const outputIndex = event.output_index
    const chunks: Array<ResponseStreamEventMessage> = []

    if (!state.toolStartedByIndex[outputIndex]) {
      const initialArguments = event.item.arguments ?? ""
      state.started = true
      state.toolStartedByIndex[outputIndex] = true
      state.toolArgumentsByIndex[outputIndex] = initialArguments
      chunks.push(
        createChunk(state, {
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: outputIndex,
                id: event.item.call_id,
                type: "function",
                function: {
                  name: event.item.name,
                  arguments: initialArguments,
                },
              },
            ],
          },
        }),
      )
      return chunks
    }

    const content = getMissingSuffix(
      state.toolArgumentsByIndex[outputIndex] ?? "",
      event.item.arguments,
    )
    if (content) {
      state.toolArgumentsByIndex[outputIndex] = `${state.toolArgumentsByIndex[outputIndex] ?? ""}${content}`
      chunks.push(
        createRoleChunk(state),
        createChunk(state, {
          delta: {
            tool_calls: [
              {
                index: outputIndex,
                type: "function",
                function: { arguments: content },
              },
            ],
          },
        }),
      )
    }

    return chunks
  }

  return []
}

function createRoleChunk(
  state: ResponseTranslationState,
): ResponseStreamEventMessage {
  if (state.started) {
    return { data: "" }
  }

  state.started = true
  return createChunk(state, { delta: { role: "assistant" } })
}

function createChunk(
  state: ResponseTranslationState,
  { delta, finishReason = null, usage }: CreateChunkOptions,
): ResponseStreamEventMessage {
  return {
    data: JSON.stringify({
      id: state.responseId,
      object: "chat.completion.chunk",
      created: state.createdAt,
      model: state.model,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
          logprobs: null,
        },
      ],
      usage,
    } satisfies ChatCompletionChunk),
  }
}

function translateMessagesToResponsesInput(
  messages: Array<Message>,
): ResponsesInput {
  // Copilot accepts a bare string for the simplest single-user prompt, but
  // multi-turn, tool, or image conversations need structured input items.
  const items = messages.flatMap((message) => translateMessage(message))

  if (
    items.length === 1
    && "role" in items[0]
    && items[0].role === "user"
    && typeof items[0].content === "string"
  ) {
    return items[0].content
  }

  return items
}

function translateMessage(message: Message): Array<ResponsesInputItem> {
  if (message.role === "tool") {
    return [
      {
        type: "function_call_output",
        call_id: message.tool_call_id ?? "",
        output: translateToolOutput(message.content),
      },
    ]
  }

  const translated: Array<ResponsesInputItem> = []

  if (hasContent(message.content)) {
    translated.push({
      role: message.role,
      content: translateContent(message.content),
    })
  }

  if (message.role === "assistant" && message.tool_calls) {
    translated.push(
      ...message.tool_calls.map((toolCall) => ({
        type: "function_call" as const,
        call_id: toolCall.id,
        name: toolCall.function.name,
        arguments: toolCall.function.arguments,
      })),
    )
  }

  return translated
}

function hasContent(content: Message["content"]): boolean {
  if (content === null) {
    return false
  }

  if (typeof content === "string") {
    return content.length > 0
  }

  return content.length > 0
}

function translateContent(
  content: Message["content"],
): ResponsesMessageInput["content"] {
  if (typeof content === "string") {
    return content
  }

  if (!content || content.length === 0) {
    return ""
  }

  return content.map((part) => translateContentPart(part))
}

function translateContentPart(part: ContentPart): ResponsesInputContentPart {
  if (part.type === "text") {
    return {
      type: "input_text",
      text: part.text,
    }
  }

  return {
    type: "input_image",
    image_url: part.image_url.url,
    detail: part.image_url.detail ?? "auto",
  }
}

// gpt-6-astra, gpt-5.4 and gpt-5.5 read a tool's image as an input_image item inside
// function_call_output.output. stringifyToolOutput drops the image, or sends the whole result as
// JSON text when it has no text part. A result without images keeps that plain string, so an
// existing history sends the same bytes and keeps its prompt-cache prefix.
function translateToolOutput(
  content: Message["content"],
): ResponsesFunctionCallOutputInput["output"] {
  if (Array.isArray(content) && content.some((part) => part.type === "image_url")) {
    return content.flatMap((part) => translateToolOutputPart(part))
  }

  return stringifyToolOutput(content)
}

// Copilot is reported to reject, in tool output, an image detail other than "low" or "high", and
// an empty text part. A Claude image block has no detail,
// so the item carries none, as in the shape those models read; an empty text part is left out.
function translateToolOutputPart(part: ContentPart): Array<ResponsesToolOutputPart> {
  if (part.type === "image_url") {
    return [{ type: "input_image", image_url: part.image_url.url }]
  }

  if (part.text === "") {
    return []
  }

  return [{ type: "input_text", text: part.text }]
}

function stringifyToolOutput(content: Message["content"]): string {
  if (typeof content === "string") {
    return content
  }

  if (!content) {
    return ""
  }

  const text = content
    .filter(
      (part): part is Extract<ContentPart, { type: "text" }> =>
        part.type === "text",
    )
    .map((part) => part.text)
    .join("\n\n")

  return text || JSON.stringify(content)
}

function translateTools(
  tools: Array<Tool> | null | undefined,
): Array<ResponsesTool> | undefined {
  if (!tools) {
    return undefined
  }

  return tools.map((tool) => ({
    type: "function",
    name: tool.function.name,
    description: tool.function.description,
    parameters: normalizeResponsesToolSchema(tool.function.parameters),
    strict: false,
  }))
}

function translateToolChoice(
  toolChoice: ChatCompletionsPayload["tool_choice"],
): ResponsesToolChoice | undefined {
  if (!toolChoice) {
    return undefined
  }

  if (typeof toolChoice === "string") {
    return toolChoice
  }

  return {
    type: "function",
    name: toolChoice.function.name,
  }
}

function translateUsage(
  usage: ResponsesApiResponse["usage"] | undefined,
): ChatCompletionResponse["usage"] | undefined {
  if (!usage) {
    return undefined
  }

  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    ...(usage.input_tokens_details?.cached_tokens !== undefined && {
      prompt_tokens_details: {
        cached_tokens: usage.input_tokens_details.cached_tokens,
      },
    }),
  }
}

function getMessageOutputText(
  content: ResponsesMessageOutputItem["content"] | undefined,
): string | undefined {
  const text = content
    ?.filter((part) => part.type === "output_text")
    .map((part) => part.text)
    .join("")

  return text || undefined
}

function getMissingSuffix(
  alreadySent: string,
  finalValue: string | undefined,
): string | undefined {
  // Responses "done" events often repeat the full text/arguments after deltas;
  // emit only the suffix that has not already been forwarded to the chat stream.
  if (!finalValue) {
    return undefined
  }

  if (!alreadySent) {
    return finalValue
  }

  if (!finalValue.startsWith(alreadySent)) {
    return undefined
  }

  const suffix = finalValue.slice(alreadySent.length)
  return suffix || undefined
}

function getResponsesReasoningText(
  response: Pick<ResponsesApiResponse, "output" | "reasoning">,
): string | undefined {
  const parts = [
    getSummaryText(response.reasoning?.summary),
    ...response.output
      .filter((item): item is ResponsesReasoningOutputItem => item.type === "reasoning")
      .map((item) => getSummaryText(item.summary)),
  ].filter((part): part is string => Boolean(part))

  return parts.length > 0 ? parts.join("\n\n") : undefined
}

function getSummaryText(summary: ResponsesReasoningSummary | undefined): string | undefined {
  if (typeof summary === "string") {
    return summary || undefined
  }

  if (!Array.isArray(summary)) {
    return undefined
  }

  const text = summary
    .map((part) => part.text)
    .filter((part): part is string => Boolean(part))
    .join("\n\n")

  return text || undefined
}

function getFinishReason(
  response: Pick<ResponsesApiResponse, "output" | "incomplete_details">,
  hasFunctionCalls: boolean,
): "stop" | "length" | "tool_calls" | "content_filter" {
  if (response.output.some((item) => item.type === "message" && item.content.some((part) => part.type === "refusal"))) {
    return "content_filter"
  }

  if (response.incomplete_details?.reason === "max_output_tokens") {
    return "length"
  }

  if (response.incomplete_details?.reason === "content_filter") {
    return "content_filter"
  }

  if (hasFunctionCalls) {
    return "tool_calls"
  }

  return "stop"
}

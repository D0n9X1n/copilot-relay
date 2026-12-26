// Non-streaming protocol translation between Claude Messages and Copilot chat completions.
import {
  isClaudeModelId,
  normalizeClaudeModelId,
  normalizeCopilotModelId,
  routeModelId,
} from "~/lib/models"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  ContentPart,
  Message,
  TextPart,
  Tool,
  ToolCall,
} from "~/copilot/types"
import type { CopilotEndpoint } from "~/copilot/endpoint"

import {
  type ClaudeAssistantHistoryBlock,
  type ClaudeAssistantMessage,
  type ClaudeMessage,
  type ClaudeMessagesPayload,
  type ClaudeResponse,
  type ClaudeSystemContentBlock,
  type ClaudeTextBlock,
  type ClaudeThinkingBlock,
  type ClaudeTool,
  type ClaudeToolResultBlock,
  type ClaudeToolUseBlock,
  type ClaudeUserContentBlock,
  type ClaudeUserMessage,
} from "~/claude/types"
import { getClaudeTurnEffort, isEffortOnlyControl, mapOpenAIStopReasonToClaude, parseUpstreamToolInput } from "~/claude/utils"
import { safetyClassifierNotice } from "~/claude/initiator"
import { HTTPError } from "~/lib/error"
import { flatText } from "~/lib/flat-text"
import {
  createClaudeToolNameMapper,
  getToolNameMapperOptionsForModel,
  type ClaudeToolNameMapper,
} from "~/claude/tool-names"

function translateModelName(model: string): string {
  return routeModelId(model)
}

interface TranslateToOpenAIOptions {
  // The first upstream attempt determines the wire hints. The possibility of a Responses
  // retry separately determines whether it is safe to change Claude's system-message roles.
  endpoint?: CopilotEndpoint
  responsesFallback?: boolean
  // The model admission routed, in wire spelling. Given, it is sent as is and the payload's model is
  // not routed again.
  upstreamModel?: string
}

export function translateToOpenAI(
  payload: ClaudeMessagesPayload,
  _settings?: undefined,
  toolNameMapper?: ClaudeToolNameMapper,
  options: TranslateToOpenAIOptions = {},
): ChatCompletionsPayload {
  const model = options.upstreamModel ?? translateModelName(payload.model)
  const mapper = toolNameMapper ?? createClaudeToolNameMapper(payload.tools, {
    ...getToolNameMapperOptionsForModel(model),
  })
  const tools = translateClaudeToolsToOpenAI(payload.tools, mapper)
  const { requested: effort } = getClaudeTurnEffort(payload)

  validateClaudeMessages(payload.messages)

  const chat = options.endpoint === "/chat/completions"
  const messages = translateClaudeMessagesToOpenAI(payload.messages, payload.system, mapper, {
    forwardBreakpoints: chat,
    useClaudeReminders: chat && !options.responsesFallback && isClaudeModelId(model),
    omitThinking: omitsReplayedThinking(model, options.endpoint),
  })

  const outputSchema = requestedOutputSchema(payload)

  return {
    model,
    messages: normalizeFinalAssistantPrefill(messages),
    // createChatCompletions also states the schema in a closing user turn, after every other pass
    // has added its messages.
    response_format: outputSchema ?
      {
        type: "json_schema",
        json_schema: { name: "output", strict: isStrictCompatibleSchema(outputSchema), schema: outputSchema },
      }
    : undefined,
    max_tokens: payload.max_tokens,
    stop: payload.stop_sequences,
    stream: payload.stream,
    temperature: payload.temperature,
    top_p: payload.top_p,
    reasoning_effort: effort,
    user: payload.metadata?.user_id,
    tools,
    tool_choice:
      tools && tools.length > 0 ?
        translateClaudeToolChoiceToOpenAI(payload.tool_choice, mapper)
      : undefined,
  }
}

// Opus 5.5 on Chat Completions has no typed thinking history, so its earlier thinking is left out
// rather than sent as assistant speech.
const omitsReplayedThinking = (model: string, endpoint: CopilotEndpoint | undefined): boolean =>
  endpoint === "/chat/completions" && normalizeCopilotModelId(model).toLowerCase() === "claude-opus-5.5"

interface ThinkingReplay {
  thinking_history: number
  thinking_unsigned: number
  assistant_text_chars: number
  prior_refusals: number
  thinking_replay: "none" | "text" | "omitted" | "blocks"
  thinking_replay_chars: number
}

const textLength = (value: unknown): number => typeof value === "string" ? value.length : 0

// A message's content as blocks: a string is one text block, and anything else holds none.
const historyBlocks = (content: unknown): Array<Record<string, unknown>> => {
  if (typeof content === "string") {
    return [{ type: "text", text: content }]
  }

  return Array.isArray(content) ? content.filter(isPlainObject) : []
}

/**
 * What a request's history holds, and how the selected route sends its earlier thinking: as blocks
 * on native Messages, left out where omitsReplayedThinking holds, and otherwise folded into the
 * assistant text as translateToOpenAI does. thinking_replay_chars counts the thinking it folds,
 * before a final prefill's trailing whitespace is trimmed. Counts and labels only, never content.
 * A malformed block counts as empty, so describing a request never fails it.
 */
export function describeThinkingReplay(messages: unknown, endpoint: CopilotEndpoint, model: string): ThinkingReplay {
  let thinkingBlocks = 0
  let unsignedBlocks = 0
  let thinkingChars = 0
  let textChars = 0
  let refusals = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isPlainObject(message)) {
      continue
    }

    for (const block of historyBlocks(message.content)) {
      if (message.role === "user") {
        if (block.type === "text" && typeof block.text === "string" && block.text.includes(safetyClassifierNotice)) {
          refusals++
        }

        continue
      }

      if (message.role !== "assistant") {
        continue
      }

      if (block.type === "thinking") {
        thinkingBlocks++
        thinkingChars += textLength(block.thinking)
        if (typeof block.signature !== "string" || block.signature === "") {
          unsignedBlocks++
        }
      } else if (block.type === "redacted_thinking") {
        thinkingBlocks++
      } else if (block.type === "text") {
        textChars += textLength(block.text)
      }
    }
  }

  let replay: ThinkingReplay["thinking_replay"] = "text"
  if (thinkingBlocks === 0) {
    replay = "none"
  } else if (endpoint === "/v1/messages") {
    replay = "blocks"
  } else if (omitsReplayedThinking(model, endpoint)) {
    replay = "omitted"
  }

  return {
    thinking_history: thinkingBlocks,
    thinking_unsigned: unsignedBlocks,
    assistant_text_chars: textChars,
    prior_refusals: refusals,
    thinking_replay: replay,
    thinking_replay_chars: replay === "text" ? thinkingChars : 0,
  }
}

// The JSON schema a request asks its reply to match, or undefined when it asks for none. A format
// the translated routes cannot express is an error rather than a silently unshaped reply. Admission
// calls this before a stream opens, so the error reaches the client as HTTP 400.
export function requestedOutputSchema(payload: Pick<ClaudeMessagesPayload, "output_config">): Record<string, unknown> | undefined {
  const format = payload.output_config?.format
  if (format === undefined || format === null) {
    return undefined
  }

  const schema = (format as { schema?: unknown }).schema
  if (format.type !== "json_schema" || typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw invalidMessage("output_config.format must be a json_schema with an object schema.")
  }

  return schema as Record<string, unknown>
}

const strictSubschemaKeys = ["items", "prefixItems", "anyOf", "$defs", "definitions"] as const

// Strict mode rejects these, and objects inside them would escape the checks below.
const strictUnsupportedKeys = ["allOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas"]

// OpenAI strict mode, which Copilot enforces on /responses, takes an object root without a
// root-level anyOf, and objects that list exactly their properties in `required` and set
// `additionalProperties: false`. Anthropic accepts optional properties, so any other schema is sent
// with strict off and left unchanged: making a property required would change the reply the
// client asked for.
function isStrictCompatibleSchema(schema: Record<string, unknown>): boolean {
  return schema.type === "object" && schema.anyOf === undefined && isStrictCompatibleNode(schema)
}

function isStrictCompatibleNode(schema: unknown): boolean {
  if (Array.isArray(schema)) {
    return schema.every(isStrictCompatibleNode)
  }

  if (typeof schema !== "object" || schema === null) {
    return true
  }

  const node = schema as Record<string, unknown>
  if (strictUnsupportedKeys.some((key) => node[key] !== undefined)) {
    return false
  }

  const isObjectNode = node.type === "object"
    || (Array.isArray(node.type) && node.type.includes("object"))
    || node.properties !== undefined
  if (isObjectNode) {
    const properties = node.properties === undefined ? {} : node.properties
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
      return false
    }

    const keys = Object.keys(properties)
    const required = node.required
    const exactlyRequired = Array.isArray(required)
      && required.length === keys.length
      && keys.every((key) => required.includes(key))
    if (node.additionalProperties !== false || !exactlyRequired) {
      return false
    }

    if (!Object.values(properties).every(isStrictCompatibleNode)) {
      return false
    }
  }

  return strictSubschemaKeys.every((key) => {
    const value = node[key]
    if (key === "$defs" || key === "definitions") {
      return typeof value !== "object" || value === null || Object.values(value).every(isStrictCompatibleNode)
    }

    return isStrictCompatibleNode(value)
  })
}

export function validateClaudeMessages(messages: ClaudeMessage[], native = false): void {
  if (!Array.isArray(messages)) {
    throw invalidMessage("Messages must be an array.")
  }

  for (const message of messages) {
    if (!message || !["user", "assistant", "system"].includes(message.role)) {
      throw invalidMessage("Unsupported message role.")
    }

    if (message.role !== "system") {
      continue
    }

    const control = message.output_config
    if (!native && (message.clear_at !== undefined || control !== undefined && !isEffortOnlyControl(control))) {
      throw invalidMessage("Translated system controls support only output_config.effort with low, medium, high, xhigh, or max; other controls require the native Messages route.")
    }

    if (typeof message.content === "string") {
      continue
    }

    if (!Array.isArray(message.content)) {
      throw invalidMessage("System message content must contain only text.")
    }

    for (const block of message.content as Array<unknown>) {
      validateSystemContentBlock(block)
    }
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// A definition must be a client tool with its input schema: the translated routes send it as an
// OpenAI function. A typed server tool, such as web_search, cannot be defined in a message here;
// its 400 names tool_addition, so Claude Code retries with the tool declared another way.
const isToolDefinition = (value: unknown): boolean =>
  isPlainObject(value)
  && typeof value.name === "string"
  && isPlainObject(value.input_schema)
  && (value.type === undefined || value.type === "custom")
  && (value.description === undefined || typeof value.description === "string")

// A system message holds text, or the mid-conversation tool changes Claude Code sends: a tool added
// by value or by reference, or a tool removed by reference. A malformed change names its block type,
// which is the wording Claude Code recognizes when it retries without the change.
function validateSystemContentBlock(block: unknown): void {
  if (!isPlainObject(block)) {
    throw invalidMessage("System message content must contain only text.")
  }

  if (block.type === "text" && typeof block.text === "string") {
    return
  }

  if (block.type !== "tool_addition" && block.type !== "tool_removal") {
    throw invalidMessage("System message content must contain only text.")
  }

  const tool = block.tool
  const isReference = isPlainObject(tool) && tool.type === "tool_reference" && typeof tool.name === "string"
  const isDefinition = isPlainObject(tool) && tool.type === "tool_definition" && isToolDefinition(tool.definition)
  if (block.type === "tool_removal" && !isReference) {
    throw invalidMessage("A tool_removal block must name a tool with a tool_reference.")
  }

  if (block.type === "tool_addition" && !isReference && !isDefinition) {
    throw invalidMessage("A tool_addition block must hold a tool_reference with a name, or a tool_definition of a client tool with a name and an input_schema.")
  }
}

// The text a system message's blocks carry. Tool changes carry none.
const systemTextBlocks = (content: Array<ClaudeSystemContentBlock>): Array<ClaudeTextBlock> =>
  content.filter((block): block is ClaudeTextBlock => block.type === "text")

// A system message whose only blocks are tool changes: the translated routes send its tools in
// tools[], so it adds no message of its own.
const holdsOnlyToolChanges = (content: string | Array<ClaudeSystemContentBlock>): boolean =>
  Array.isArray(content) && content.length > 0 && systemTextBlocks(content).length === 0

// Copilot's Chat client budgets four explicit breakpoints. Keep the established Claude-only
// encoding intact; on other Chat paths, retain the latest distinct marked messages.
const maxChatBreakpoints = 4

interface HistoryOptions {
  forwardBreakpoints: boolean
  useClaudeReminders: boolean
  omitThinking: boolean
}

function translateClaudeMessagesToOpenAI(
  claudeMessages: Array<ClaudeMessage>,
  system: string | Array<ClaudeTextBlock> | undefined,
  toolNameMapper: ClaudeToolNameMapper,
  options: HistoryOptions,
): Array<Message> {
  const { forwardBreakpoints, useClaudeReminders } = options
  const translated = handleSystemPrompt(system)

  // System blocks join into one message, so a breakpoint on any block marks the end of
  // the whole prompt.
  if (forwardBreakpoints && hasCacheBreakpoint(system)) {
    markCacheBreakpoint(translated.at(-1))
  }

  for (const message of claudeMessages) {
    const start = translated.length
    translated.push(...translateClaudeMessage(message, toolNameMapper, options))

    if (forwardBreakpoints) {
      markMessageBreakpoints(message, translated, start)
    }
  }

  if (forwardBreakpoints && !useClaudeReminders && translated.length > maxChatBreakpoints) {
    let kept = 0
    for (let i = translated.length - 1; i >= 0; i--) {
      const message = translated[i]!
      if (message.copilot_cache_control) {
        if (kept === maxChatBreakpoints) {
          delete message.copilot_cache_control
        } else {
          kept++
        }
      }
    }
  }

  return translated
}

// Put each breakpoint on the translated message that holds its block. Tool results stay
// separate messages; blocks that join into one message share its mark, so a breakpoint
// on an earlier block moves to the end of that message. handleUserMessage emits one tool
// message per tool_result, in order, then one user message for the remaining blocks.
function markMessageBreakpoints(message: ClaudeMessage, translated: Array<Message>, start: number): void {
  if (message.role !== "user" || !Array.isArray(message.content)) {
    // These translate to at most one message. A breakpoint on a turn that translates
    // to nothing marks the previous message.
    if (hasCacheBreakpoint(message.content)) {
      markCacheBreakpoint(translated.at(-1))
    }

    return
  }

  let toolIndex = start
  for (const block of message.content) {
    if (block.type === "tool_result") {
      if (isCacheBreakpoint(block)) {
        markCacheBreakpoint(translated[toolIndex])
      }

      toolIndex += 1
    } else if (isCacheBreakpoint(block)) {
      markCacheBreakpoint(translated.at(-1))
    }
  }
}

function translateClaudeMessage(
  message: ClaudeMessage,
  toolNameMapper: ClaudeToolNameMapper,
  { useClaudeReminders, omitThinking }: HistoryOptions,
): Array<Message> {
  switch (message.role) {
    case "user":
      return handleUserMessage(message)
    case "assistant":
      return handleAssistantMessage(message, toolNameMapper, omitThinking)
    case "system": {
      // An empty control message carries only effort, which getClaudeTurnEffort reads. A message
      // that holds only tool changes adds nothing either: its tools travel in tools[].
      if (holdsOnlyToolChanges(message.content)) {
        return []
      }

      const content = typeof message.content === "string" ? message.content : systemTextBlocks(message.content)
      if (
        message.output_config !== undefined
        && (typeof content === "string"
          ? content.length === 0
          : content.every((block) => block.text.length === 0))
      ) {
        return []
      }

      return useClaudeReminders ? toSystemReminder(content) : handleSystemPrompt(content)
    }
    default:
      throw invalidMessage("Unsupported message role.")
  }
}

// Copilot's chat route appears to fold system messages into Claude's system
// prompt: while new system turns keep arriving later in a conversation, each
// request reads only the tools and the original system prompt from cache. A user
// turn holding a <system-reminder>, the form Claude Code uses for most harness
// context, keeps the operator text in place and the prefix append-only. See
// "Chat route: system turns and cache breakpoints" in wiki/EN-Internals.md.
function toSystemReminder(content: string | Array<ClaudeTextBlock>): Array<Message> {
  const text = typeof content === "string" ? content : content.map((block) => block.text).join("\n\n")
  if (text.trim().length === 0) {
    return []
  }

  return [{ role: "user", content: flatText(`<system-reminder>\n${text}\n</system-reminder>`) }]
}

// Claude Code marks the end of each cached prefix with cache_control on a content block.
const isCacheBreakpoint = (block: object): boolean => "cache_control" in block && Boolean(block.cache_control)

// Content is a string, an array of blocks, or a null that a client sent for an absent field.
const hasCacheBreakpoint = (content: unknown): boolean => Array.isArray(content) && content.some(isCacheBreakpoint)

// Chat Completions has no cache_control. Copilot reads copilot_cache_control,
// which VS Code Copilot Chat sets on the message that ends a cached prefix.
const markCacheBreakpoint = (message: Message | undefined): void => {
  if (message) {
    message.copilot_cache_control = { type: "ephemeral" }
  }
}

const invalidMessage = (message: string): HTTPError => new HTTPError(
  message,
  new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  }),
  message,
)

function handleSystemPrompt(
  system: string | Array<ClaudeTextBlock> | undefined,
): Array<Message> {
  if (!system) {
    return []
  }

  if (typeof system === "string") {
    return [{ role: "system", content: system }]
  }

  // Claude accepts multiple system text blocks; Copilot chat expects one
  // system message, so preserve block boundaries with blank lines.
  return [{ role: "system", content: system.map((block) => block.text).join("\n\n") }]
}

function handleUserMessage(message: ClaudeUserMessage): Array<Message> {
  const newMessages: Array<Message> = []

  if (Array.isArray(message.content)) {
    const toolResultBlocks = message.content.filter(
      (block): block is ClaudeToolResultBlock => block.type === "tool_result",
    )
    const otherBlocks = message.content.filter((block) => block.type !== "tool_result")

    // Tool results must become standalone OpenAI tool messages before any
    // remaining user content, otherwise upstream cannot associate them with
    // prior assistant tool calls.
    for (const block of toolResultBlocks) {
      newMessages.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content: mapContent(block.content),
      })
    }

    if (otherBlocks.length > 0) {
      newMessages.push({
        role: "user",
        content: mapContent(otherBlocks),
      })
    }
  } else {
    newMessages.push({
      role: "user",
      content: mapContent(message.content),
    })
  }

  return newMessages
}

function handleAssistantMessage(
  message: ClaudeAssistantMessage,
  toolNameMapper: ClaudeToolNameMapper,
  omitThinking: boolean,
): Array<Message> {
  if (!Array.isArray(message.content)) {
    return [{ role: "assistant", content: mapContent(message.content) }]
  }

  const toolUseBlocks = message.content.filter(
    (block): block is ClaudeToolUseBlock => block.type === "tool_use",
  )
  // Opus Chat has no typed thinking history. Do not turn it into assistant speech
  // or a prefill. Other targets retain their existing cache prefix.
  const visibleOnly = omitThinking && message.content.some((block) =>
    block.type === "thinking" || block.type === "redacted_thinking",
  )
  if (!toolUseBlocks.length && !visibleOnly) {
    return [{ role: "assistant", content: mapContent(message.content) }]
  }

  const textBlocks = message.content.filter((block) => block.type === "text")
  const thinkingBlocks = visibleOnly ? [] : message.content.filter((block) => block.type === "thinking")
  const content = [
    ...textBlocks.map((block) => block.text),
    ...thinkingBlocks.map((block) => block.thinking),
  ].join("\n\n")
  if (!toolUseBlocks.length) {
    return content.trim() ? [{ role: "assistant", content }] : []
  }

  return [{
    role: "assistant",
    content: visibleOnly && !content.trim() ? null : content || null,
    tool_calls: toolUseBlocks.map((toolUse) => ({
      id: toolUse.id,
      type: "function",
      function: {
        name: toolNameMapper.toOpenAI(toolUse.name),
        arguments: JSON.stringify(toolUse.input),
      },
    })),
  }]
}

const continuePrefillPrompt =
  "Continue the assistant response from the previous assistant message."

const normalizeFinalAssistantPrefill = (
  messages: Array<Message>,
): Array<Message> => {
  let lastAssistantIndex = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "assistant") {
      lastAssistantIndex = index
      break
    }
  }

  if (lastAssistantIndex < 0) {
    return messages
  }

  if (lastAssistantIndex !== messages.length - 1) {
    return messages
  }

  const lastAssistant = messages[lastAssistantIndex]
  if (typeof lastAssistant.content !== "string") {
    return messages.slice(0, -1)
  }

  // Claude Messages allows a final assistant message as a prefill prefix.
  // Copilot rejects that shape, so keep the prefix as context and append a
  // minimal user turn that asks upstream to continue from it.
  const trimmedContent = flatText(lastAssistant.content.trimEnd())
  const nextMessages = [...messages]
  if (trimmedContent) {
    nextMessages[lastAssistantIndex] = {
      ...lastAssistant,
      content: trimmedContent,
    }
    nextMessages.push({ role: "user", content: continuePrefillPrompt })
  } else {
    nextMessages.pop()
  }

  return nextMessages
}

function mapContent(
  content:
    | string
    | Array<ClaudeUserContentBlock | ClaudeAssistantHistoryBlock>,
): string | Array<ContentPart> | null {
  if (typeof content === "string") {
    return content
  }

  if (!Array.isArray(content)) {
    return null
  }

  const hasImage = content.some((block) => block.type === "image")
  if (!hasImage) {
    // Without images the OpenAI-compatible chat surface accepts plain strings;
    // image messages must use content parts instead.
    return content
      .filter(
        (block): block is ClaudeTextBlock | ClaudeThinkingBlock =>
          block.type === "text" || block.type === "thinking",
      )
      .map((block) => (block.type === "text" ? block.text : block.thinking))
      .join("\n\n")
  }

  const contentParts: Array<ContentPart> = []
  for (const block of content) {
    switch (block.type) {
      case "text": {
        contentParts.push({ type: "text", text: block.text })
        break
      }
      case "thinking": {
        contentParts.push({ type: "text", text: block.thinking })
        break
      }
      case "image": {
        contentParts.push({
          type: "image_url",
          image_url: {
            url: flatText(`data:${block.source.media_type};base64,${block.source.data}`),
          },
        })
        break
      }
    }
  }

  return contentParts
}

function translateClaudeToolsToOpenAI(
  claudeTools: Array<ClaudeTool> | undefined,
  toolNameMapper: ClaudeToolNameMapper,
): Array<Tool> | undefined {
  if (!claudeTools || claudeTools.length === 0) {
    return undefined
  }

  const tools = claudeTools.flatMap((tool) => {
    if (!tool.input_schema) {
      return []
    }

    return [{
      type: "function" as const,
      function: {
        name: toolNameMapper.toOpenAI(tool.name),
        description: tool.description,
        parameters: tool.input_schema,
      },
    }]
  })

  return tools.length > 0 ? tools : undefined
}

function translateClaudeToolChoiceToOpenAI(
  claudeToolChoice: ClaudeMessagesPayload["tool_choice"],
  toolNameMapper: ClaudeToolNameMapper,
): ChatCompletionsPayload["tool_choice"] {
  if (!claudeToolChoice) {
    return undefined
  }

  switch (claudeToolChoice.type) {
    case "auto": {
      return "auto"
    }
    case "any": {
      return "required"
    }
    case "tool": {
      if (claudeToolChoice.name) {
        return {
          type: "function",
          function: { name: toolNameMapper.toOpenAI(claudeToolChoice.name) },
        }
      }

      return undefined
    }
    case "none": {
      return "none"
    }
    default: {
      return undefined
    }
  }
}

export function translateToClaude(
  response: ChatCompletionResponse,
  toolNameMapper: ClaudeToolNameMapper = createClaudeToolNameMapper(undefined),
): ClaudeResponse {
  const allThinkingBlocks: Array<ClaudeThinkingBlock> = []
  const allTextBlocks: Array<ClaudeTextBlock> = []
  const allToolUseBlocks: Array<ClaudeToolUseBlock> = []
  let stopReason: "stop" | "length" | "tool_calls" | "content_filter" | null = null

  stopReason = response.choices[0]?.finish_reason ?? stopReason

  // Multiple choices can mix text and tool calls. Claude has one stop_reason,
  // so prefer tool_calls when present while preserving a normal stop result.
  for (const choice of response.choices) {
    allThinkingBlocks.push(
      ...getClaudeThinkingBlocks(
        choice.message.reasoning_text ?? choice.message.reasoning_content,
      ),
    )
    allTextBlocks.push(...getClaudeTextBlocks(choice.message.content))
    if (choice.finish_reason === "tool_calls" && !choice.message.refusal) {
      allToolUseBlocks.push(...getClaudeToolUseBlocks(choice.message.tool_calls, toolNameMapper))
    }

    if (choice.finish_reason === "tool_calls" || stopReason === "stop") {
      stopReason = choice.finish_reason
    }
  }

  return {
    id: response.id,
    type: "message",
    role: "assistant",
    model: normalizeClaudeModelId(response.model),
    content: [...allThinkingBlocks, ...allTextBlocks, ...allToolUseBlocks],
    stop_reason: response.choices.some((choice) => choice.message.refusal) ? "refusal" : mapOpenAIStopReasonToClaude(stopReason),
    stop_sequence: null,
    usage: {
      input_tokens:
        (response.usage?.prompt_tokens ?? 0)
        - (response.usage?.prompt_tokens_details?.cached_tokens ?? 0),
      output_tokens: response.usage?.completion_tokens ?? 0,
      ...(response.usage?.prompt_tokens_details?.cached_tokens !== undefined && {
        cache_read_input_tokens: response.usage.prompt_tokens_details.cached_tokens,
      }),
    },
  }
}

function getClaudeThinkingBlocks(
  reasoningContent: string | null | undefined,
): Array<ClaudeThinkingBlock> {
  if (!reasoningContent) {
    return []
  }

  return [{ type: "thinking", thinking: reasoningContent }]
}

function getClaudeTextBlocks(
  messageContent: Message["content"],
): Array<ClaudeTextBlock> {
  if (typeof messageContent === "string") {
    return [{ type: "text", text: messageContent }]
  }

  if (Array.isArray(messageContent)) {
    return messageContent
      .filter((part): part is TextPart => part.type === "text")
      .map((part) => ({ type: "text", text: part.text }))
  }

  return []
}

function getClaudeToolUseBlocks(
  toolCalls: Array<ToolCall> | undefined,
  toolNameMapper: ClaudeToolNameMapper,
): Array<ClaudeToolUseBlock> {
  if (!toolCalls) {
    return []
  }

  return toolCalls.map((toolCall) => {
    const name = toolNameMapper.toClaude(toolCall.function.name)
    return {
      type: "tool_use",
      id: toolCall.id,
      name,
      input: parseUpstreamToolInput(name, toolCall.function.arguments),
    }
  })
}

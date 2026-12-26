// Codex's OpenAI Responses requests: the Copilot model each one reaches, and the few fields Copilot
// rejects. Everything else in the body is forwarded as Codex sent it.
import type { ProxyConfig } from "~/lib/config"
import { HTTPError } from "~/lib/error"
import { isClaudeModelId, isRetiredDesktopRoute, matchModelId, modelNotAllowedMessage, staleDesktopMessage } from "~/lib/models"
import {
  cachedCatalogModels,
  clampReasoningEffort,
  ensureCopilotModelCatalog,
  getCachedCopilotModel,
  pinCopilotModelCatalog,
  type CopilotModel,
} from "~/copilot/models"
import { isRelaySearchItem, isRelayThinking } from "./thinking"

export type CodexPayload = Record<string, unknown> & { model: string; input: unknown }

interface PreparedCodexRequest {
  payload: CodexPayload
  // Names of the fields removed because Copilot rejects them, for the request log.
  removed: Array<string>
  requestedEffort?: string
  effectiveEffort?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// An error in the shape the OpenAI Responses API uses, which is the shape Codex parses.
const codexRequestError = (message: string, code: string, status = 400): HTTPError =>
  new HTTPError(
    message,
    Response.json({ error: { message, type: "invalid_request_error", code } }, { status }),
    message,
  )

export const parseCodexPayload = (text: string): CodexPayload => {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw codexRequestError("The request body is not valid JSON.", "invalid_json")
  }

  if (!isRecord(body) || typeof body.model !== "string" || body.model.trim() === "") {
    throw codexRequestError("The request needs a model.", "missing_model")
  }

  if (typeof body.input !== "string" && !Array.isArray(body.input)) {
    throw codexRequestError("The request needs an input string or array.", "missing_input")
  }

  return body as CodexPayload
}

interface CodexRoute {
  model: string
  // responses: Copilot /responses, forwarded. messages: Copilot /v1/messages, translated.
  api: "responses" | "messages"
}

// Check selection before discovery, then rematch only that selection for catalog wire casing.
export const resolveCodexModel = async (
  config: ProxyConfig,
  requested: unknown,
  signal?: AbortSignal,
): Promise<CodexRoute> => {
  if (typeof requested === "string" && isRetiredDesktopRoute(requested.trim().replace(/\[1m\]/gi, ""))) {
    throw codexRequestError(staleDesktopMessage, "relay_unsupported_model")
  }

  const selected = matchModelId(requested, cachedCatalogModels(config))
  if (selected === undefined) {
    throw codexRequestError(modelNotAllowedMessage, "relay_model_not_allowed")
  }

  // A selected new ID may discover capabilities. Pin them for every later pass.
  await ensureCopilotModelCatalog(config, selected, signal)
  pinCopilotModelCatalog(config)

  const model = matchModelId(selected, cachedCatalogModels(config))
  if (model === undefined) {
    throw codexRequestError(modelNotAllowedMessage, "relay_model_not_allowed")
  }

  const capabilities = getCachedCopilotModel(config, model)
  const notChat = capabilities?.type !== undefined && capabilities.type !== "chat"
  if (isClaudeModelId(model)) {
    if (capabilities === undefined) {
      throw codexRequestError(
        `${requested} is not in Copilot's model list. Check copilot-relay models for the exact Claude model ID.`,
        "relay_unsupported_model",
      )
    }

    if (notChat || (capabilities.supportedEndpoints !== undefined && !capabilities.supportedEndpoints.includes("/v1/messages"))) {
      throw codexRequestError(
        `${model} does not serve Claude Messages on Copilot, which Codex needs for Claude models.`,
        "relay_unsupported_endpoint",
      )
    }

    return { model, api: "messages" }
  }

  const noResponses =
    capabilities?.supportedEndpoints !== undefined && !capabilities.supportedEndpoints.includes("/responses")

  if (notChat || noResponses) {
    throw codexRequestError(
      `${model} does not serve the Responses API on Copilot. Choose a model that lists /responses in copilot-relay models.`,
      "relay_unsupported_endpoint",
    )
  }

  return { model, api: "responses" }
}

/**
 * The body sent to Copilot for a Codex request.
 *
 * Copilot answers HTTP 400 to `service_tier`, to an `image_generation` tool, and to an effort it
 * does not accept, so those change. The relay's own Claude thinking and search items are removed.
 * Every other field, including Codex's prompt_cache_key and GPT's encrypted reasoning, is forwarded
 * unchanged.
 */
export const prepareCodexPayload = (
  payload: CodexPayload,
  model: string,
  capabilities: CopilotModel | undefined,
): PreparedCodexRequest => {
  // Built without the field: V8 serializes an object more slowly once a property was deleted from it.
  const { service_tier: _serviceTier, ...forwarded } = payload
  const prepared: CodexPayload = { ...forwarded, model }
  const removed: Array<string> = Object.hasOwn(payload, "service_tier") ? ["service_tier"] : []

  // A conversation that switched from a Claude model carries the relay's Claude thinking and searches
  // in reasoning items. Only Claude can read them; GPT models get the rest of the history.
  if (Array.isArray(prepared.input)) {
    const input = prepared.input.filter((item) =>
      !isRecord(item) || !isRelaySearchItem(item) && !(item.type === "reasoning" && isRelayThinking(item.encrypted_content)))

    if (input.length !== prepared.input.length) {
      prepared.input = input
      removed.push("claude_reasoning")
    }
  }

  if (Array.isArray(prepared.tools)) {
    const tools = prepared.tools.filter((tool) => !(isRecord(tool) && tool.type === "image_generation"))

    if (tools.length !== prepared.tools.length) {
      prepared.tools = tools
      removed.push("image_generation")
    }
  }

  const reasoning = isRecord(prepared.reasoning) ? prepared.reasoning : undefined
  const requestedEffort = typeof reasoning?.effort === "string" ? reasoning.effort : undefined
  let effectiveEffort = requestedEffort

  if (reasoning !== undefined && requestedEffort !== undefined) {
    effectiveEffort = clampReasoningEffort(requestedEffort, capabilities?.reasoningEfforts)

    if (effectiveEffort === undefined) {
      const { effort: _effort, ...withoutEffort } = reasoning
      prepared.reasoning = withoutEffort
    } else if (effectiveEffort !== requestedEffort) {
      prepared.reasoning = { ...reasoning, effort: effectiveEffort }
    }
  }

  return { payload: prepared, removed, requestedEffort, effectiveEffort }
}

/**
 * Who started a Codex request, for Copilot's x-initiator header.
 *
 * A request continues the agent's own work unless its last input item is a user message: after a
 * tool call the last item is the tool's output. Codex marks its subagents (review, compaction,
 * memory consolidation, spawned agents) with x-openai-subagent, and those are always the agent.
 */
export const getCodexInitiator = (input: unknown, subagent: string | undefined): "agent" | "user" => {
  if (subagent !== undefined) {
    return "agent"
  }

  if (typeof input === "string") {
    return "user"
  }

  const last = Array.isArray(input) ? input.at(-1) : undefined
  const isUserMessage =
    isRecord(last)
    && last.role === "user"
    && (last.type === undefined || last.type === "message")

  return isUserMessage ? "user" : "agent"
}

// Whether any input item carries an image, including images inside tool output.
export const includesImage = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(includesImage)
  }

  if (!isRecord(value)) {
    return false
  }

  return value.type === "input_image" || Object.values(value).some(includesImage)
}

/**
 * A stream holding only `response.failed` with code `context_length_exceeded`.
 *
 * Copilot reports a prompt over the model's input limit as HTTP 400, which Codex treats as a fatal
 * error. Codex recognizes a context-window overflow only from this event, and answers it by
 * compacting the conversation.
 */
export const contextOverflowStream = (requestId: string, message: string): string => {
  const event = {
    type: "response.failed",
    response: {
      id: `resp_relay_${requestId}`,
      object: "response",
      status: "failed",
      error: { code: "context_length_exceeded", message },
    },
  }

  return `event: response.failed\ndata: ${JSON.stringify(event)}\n\n`
}

// Token estimator for Claude Code's /v1/messages/count_tokens endpoint.
import { isEncoding, loadTokenCounter, type Encoding, type TokenCounter } from "~/lib/bpe"
import type {
  ChatCompletionsPayload,
  ContentPart,
  Message,
  Tool,
  ToolCall,
} from "~/copilot/types"

export interface TokenizerModel {
  capabilities: {
    tokenizer: string
  }
  id: string
}

// A loaded encoding stays for the life of the process. Nothing is loaded before the first count.
const counters = new Map<Encoding, Promise<TokenCounter>>()

const calculateToolCallsTokens = (
  toolCalls: Array<ToolCall>,
  countTokens: TokenCounter,
  constants: ReturnType<typeof getModelConstants>,
): number => {
  let tokens = 0
  for (const toolCall of toolCalls) {
    tokens += constants.funcInit
    tokens += countTokens(JSON.stringify(toolCall))
  }

  tokens += constants.funcEnd
  return tokens
}

const calculateContentPartsTokens = (
  contentParts: Array<ContentPart>,
  countTokens: TokenCounter,
): number => {
  let tokens = 0
  for (const part of contentParts) {
    if (part.type === "image_url") {
      // Bounded local advisory estimate, not actual provider billing.
      // Never tokenize, fetch, or decode image data or URLs.
      tokens += 4096
    } else if (part.text) {
      tokens += countTokens(part.text)
    }
  }

  return tokens
}

const calculateMessageTokens = (
  message: Message,
  countTokens: TokenCounter,
  constants: ReturnType<typeof getModelConstants>,
): number => {
  // Mirrors OpenAI chat formatting heuristics closely enough for UI budgeting;
  // /count_tokens is advisory and should not call real Copilot services.
  const tokensPerMessage = 3
  const tokensPerName = 1
  let tokens = tokensPerMessage

  for (const [key, value] of Object.entries(message)) {
    if (typeof value === "string") {
      tokens += countTokens(value)
    }

    if (key === "name") {
      tokens += tokensPerName
    }

    if (key === "tool_calls") {
      tokens += calculateToolCallsTokens(
        value as Array<ToolCall>,
        countTokens,
        constants,
      )
    }

    if (key === "content" && Array.isArray(value)) {
      tokens += calculateContentPartsTokens(
        value as Array<ContentPart>,
        countTokens,
      )
    }
  }

  return tokens
}

const calculateTokens = (
  messages: Array<Message>,
  countTokens: TokenCounter,
  constants: ReturnType<typeof getModelConstants>,
): number => {
  if (messages.length === 0) {
    return 0
  }

  let numTokens = 0
  for (const message of messages) {
    numTokens += calculateMessageTokens(message, countTokens, constants)
  }

  // Every reply is primed with <|start|>assistant<|message|>, which the chat format counts as 3.
  numTokens += 3
  return numTokens
}

// count_tokens is advisory, so an unknown tokenizer falls back to o200k_base instead of failing.
const getTokenCounter = (tokenizer: string): Promise<TokenCounter> => {
  const encoding = isEncoding(tokenizer) ? tokenizer : "o200k_base"
  let counter = counters.get(encoding)
  if (counter === undefined) {
    counter = loadTokenCounter(encoding)
    counters.set(encoding, counter)
    // A table that could not be read is tried again by the next count.
    counter.catch(() => counters.delete(encoding))
  }

  return counter
}

const getTokenizerFromModel = (model: TokenizerModel): string =>
  model.capabilities.tokenizer || "o200k_base"

// Tool/function overhead differs by tokenizer family. Keep these constants
// small and explicit so count_tokens remains deterministic in tests.
const getModelConstants = (model: TokenizerModel) =>
  model.id === "gpt-3.5-turbo" || model.id === "gpt-4"
    ? {
        funcInit: 10,
        propInit: 3,
        propKey: 3,
        enumInit: -3,
        enumItem: 3,
        funcEnd: 12,
      }
    : {
        funcInit: 7,
        propInit: 3,
        propKey: 3,
        enumInit: -3,
        enumItem: 3,
        funcEnd: 12,
      }

const calculateParameterTokens = (
  key: string,
  prop: unknown,
  context: {
    countTokens: TokenCounter
    constants: ReturnType<typeof getModelConstants>
  },
): number => {
  const { countTokens, constants } = context
  let tokens = constants.propKey

  if (typeof prop !== "object" || prop === null) {
    return tokens
  }

  const param = prop as {
    type?: string
    description?: string
    enum?: Array<unknown>
    [key: string]: unknown
  }

  const paramName = key
  const paramType = param.type || "string"
  let paramDesc = param.description || ""

  if (param.enum && Array.isArray(param.enum)) {
    tokens += constants.enumInit
    for (const item of param.enum) {
      tokens += constants.enumItem
      tokens += countTokens(String(item))
    }
  }

  if (paramDesc.endsWith(".")) {
    paramDesc = paramDesc.slice(0, -1)
  }

  const line = `${paramName}:${paramType}:${paramDesc}`
  tokens += countTokens(line)

  const excludedKeys = new Set(["type", "description", "enum"])
  for (const propertyName of Object.keys(param)) {
    if (excludedKeys.has(propertyName)) {
      continue
    }

    const propertyValue = param[propertyName]
    const propertyText =
      typeof propertyValue === "string" ? propertyValue : JSON.stringify(propertyValue)
    tokens += countTokens(`${propertyName}:${propertyText}`)
  }

  return tokens
}

const calculateParametersTokens = (
  parameters: unknown,
  countTokens: TokenCounter,
  constants: ReturnType<typeof getModelConstants>,
): number => {
  if (!parameters || typeof parameters !== "object") {
    return 0
  }

  const params = parameters as Record<string, unknown>
  let tokens = 0

  for (const [key, value] of Object.entries(params)) {
    if (key === "properties") {
      const properties = value as Record<string, unknown>
      if (Object.keys(properties).length > 0) {
        tokens += constants.propInit
        for (const propKey of Object.keys(properties)) {
          tokens += calculateParameterTokens(propKey, properties[propKey], {
            countTokens,
            constants,
          })
        }
      }
    } else {
      const paramText =
        typeof value === "string" ? value : JSON.stringify(value)
      tokens += countTokens(`${key}:${paramText}`)
    }
  }

  return tokens
}

const calculateToolTokens = (
  tool: Tool,
  countTokens: TokenCounter,
  constants: ReturnType<typeof getModelConstants>,
): number => {
  let tokens = constants.funcInit
  const definition = tool.function
  const functionName = definition.name
  let functionDescription = definition.description || ""

  if (functionDescription.endsWith(".")) {
    functionDescription = functionDescription.slice(0, -1)
  }

  tokens += countTokens(`${functionName}:${functionDescription}`)

  if (typeof definition.parameters === "object" && definition.parameters !== null) {
    tokens += calculateParametersTokens(definition.parameters, countTokens, constants)
  }

  return tokens
}

const numTokensForTools = (
  tools: Array<Tool>,
  countTokens: TokenCounter,
  constants: ReturnType<typeof getModelConstants>,
): number => {
  let funcTokenCount = 0
  for (const tool of tools) {
    funcTokenCount += calculateToolTokens(tool, countTokens, constants)
  }

  funcTokenCount += constants.funcEnd
  return funcTokenCount
}

export const getTokenCount = async (
  payload: ChatCompletionsPayload,
  model: TokenizerModel,
): Promise<{ input: number; output: number }> => {
  const tokenizer = getTokenizerFromModel(model)
  const countTokens = await getTokenCounter(tokenizer)

  const inputMessages = payload.messages.filter((msg) => msg.role !== "assistant")
  const outputMessages = payload.messages.filter((msg) => msg.role === "assistant")

  const constants = getModelConstants(model)
  let inputTokens = calculateTokens(inputMessages, countTokens, constants)
  if (payload.tools && payload.tools.length > 0) {
    inputTokens += numTokensForTools(payload.tools, countTokens, constants)
  }

  const outputTokens = calculateTokens(outputMessages, countTokens, constants)

  return { input: inputTokens, output: outputTokens }
}

import { flatText } from "~/lib/flat-text"
import { normalizeGeminiChatTools } from "./tool-schema"
import type { ChatCompletionsPayload, Message } from "./types"

const maxUserLength = 64
const geminiToolSchemaModels = new Set(["gemini-4-neon", "gemini-4-carbon"])

export const sanitizeUserIdentifier = (
  user: string | null | undefined,
): string | undefined => {
  if (!user) {
    return undefined
  }

  return user.length > maxUserLength ? flatText(user.slice(0, maxUserLength)) : user
}

export type ChatCompletionsRequestPayload = ChatCompletionsPayload & {
  max_completion_tokens?: number | null
}

// Neon expects parallel results in call order even when the client supplies IDs.
// Match only a complete adjacent batch, before chat moves images out of the results.
export function orderNeonToolResults(payload: ChatCompletionsPayload): ChatCompletionsPayload {
  if (payload.model !== "gemini-4-neon") {
    return payload
  }

  const { messages } = payload
  let ordered: Message[] | undefined
  for (const [index, message] of messages.entries()) {
    const calls = message.tool_calls
    if (message.role !== "assistant" || !calls || calls.length < 2) {
      continue
    }

    const start = index + 1
    const end = start + calls.length
    if (end > messages.length || messages[end]?.role === "tool") {
      continue
    }

    const byId = new Map<string, Message>()
    for (let i = start; i < end; i++) {
      const result = messages[i]
      const id = result.tool_call_id
      if (result.role !== "tool" || typeof id !== "string" || !id.trim()) {
        break
      }

      byId.set(id, result)
    }

    const batch: Message[] = []
    for (const { id } of calls) {
      const result = byId.get(id)
      if (!result) {
        break
      }

      byId.delete(id)
      batch.push(result)
    }

    if (batch.length !== calls.length || batch.every((result, i) => result === messages[start + i])) {
      continue
    }

    ordered ??= messages.slice()
    for (const [i, result] of batch.entries()) {
      ordered[start + i] = result
    }
  }

  return ordered ? { ...payload, messages: ordered } : payload
}

export function buildChatRequestPayload(payload: ChatCompletionsPayload): ChatCompletionsRequestPayload {
  const result: ChatCompletionsRequestPayload = { ...payload, user: sanitizeUserIdentifier(payload.user) }
  if (payload.tools && geminiToolSchemaModels.has(payload.model)) {
    result.tools = normalizeGeminiChatTools(payload.tools)
  }

  // GPT-5-class endpoints reject max_tokens; older chat endpoints still require it.
  if (payload.model.startsWith("gpt-5") && payload.max_tokens !== undefined && payload.max_tokens !== null) {
    result.max_tokens = undefined
    result.max_completion_tokens = payload.max_tokens
  }

  return result
}

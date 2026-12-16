import { normalizeGeminiChatTools } from "./tool-schema"
import type { ChatCompletionsPayload } from "./types"

const maxUserLength = 64

export const sanitizeUserIdentifier = (
  user: string | null | undefined,
): string | undefined => user ? user.slice(0, maxUserLength) : undefined

export type ChatCompletionsRequestPayload = ChatCompletionsPayload & {
  max_completion_tokens?: number | null
}

export function buildChatRequestPayload(payload: ChatCompletionsPayload): ChatCompletionsRequestPayload {
  const result: ChatCompletionsRequestPayload = { ...payload, user: sanitizeUserIdentifier(payload.user) }
  if ((payload.model === "gemini-4-neon" || payload.model === "gemini-4-carbon") && payload.tools) {
    result.tools = normalizeGeminiChatTools(payload.tools)
  }

  // GPT-5-class endpoints reject max_tokens; older chat endpoints still require it.
  if (payload.model.startsWith("gpt-5") && payload.max_tokens !== undefined && payload.max_tokens !== null) {
    result.max_tokens = undefined
    result.max_completion_tokens = payload.max_tokens
  }

  return result
}

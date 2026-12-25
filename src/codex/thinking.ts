// Claude thinking carried through Codex. Codex keeps a reasoning item's encrypted_content and sends
// it back on the next turn, so the relay puts a Claude thinking block there, base64url JSON behind a
// prefix that marks it as the relay's. The searches of a turn travel the same way: Codex clears the
// encrypted_content of every other item for a provider that is not OpenAI, and a web_search_call
// has no field for its sources.
type JsonRecord = Record<string, unknown>
type ClaudeBlock = JsonRecord & { type: string }

const thinkingPrefix = "copilot-relay.claude-thinking.v1:"

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Whether a Claude block is a search the relay ran, or its result. */
export const isSearchBlock = (block: unknown): block is ClaudeBlock =>
  isRecord(block) && (block.type === "server_tool_use" || block.type === "web_search_tool_result")

export const encodeThinking = (block: JsonRecord): string =>
  thinkingPrefix + Buffer.from(JSON.stringify(block), "utf8").toString("base64url")

/** All searches of a reply: Claude's calls, then their results. */
export interface CarriedSearches {
  type: "web_search"
  blocks: Array<ClaudeBlock>
  // For each call, how many of the reply's other blocks came after it, up to the results.
  after: Array<number>
}

export const encodeSearches = (blocks: Array<JsonRecord>, after: Array<number>): string =>
  encodeThinking({ type: "web_search", blocks, after })

/** The id of a web_search_call item the relay wrote, which tells it from one Copilot wrote. */
export const relaySearchId = (id: string): string => `ws_relay_${id}`

export const isRelaySearchItem = (item: JsonRecord): boolean =>
  item.type === "web_search_call" && typeof item.id === "string" && item.id.startsWith("ws_relay_")

/** Whether a reasoning item's encrypted_content is one the relay wrote for Claude. */
export const isRelayThinking = (encrypted: unknown): boolean =>
  typeof encrypted === "string" && encrypted.startsWith(thinkingPrefix)

/** What a reasoning item carries for Claude, or undefined when it is not the relay's. */
export const decodeThinking = (encrypted: unknown): ClaudeBlock | CarriedSearches | undefined => {
  if (typeof encrypted !== "string" || !isRelayThinking(encrypted)) {
    return undefined
  }

  let block: unknown
  try {
    block = JSON.parse(Buffer.from(encrypted.slice(thinkingPrefix.length), "base64url").toString("utf8"))
  } catch {
    return undefined
  }

  if (!isRecord(block)) {
    return undefined
  }

  if (block.type === "web_search" && Array.isArray(block.blocks) && Array.isArray(block.after)) {
    return { type: "web_search", blocks: block.blocks.filter(isSearchBlock), after: block.after }
  }

  if (block.type === "thinking" && typeof block.thinking === "string" && typeof block.signature === "string") {
    return { type: "thinking", thinking: block.thinking, signature: block.signature }
  }

  if (block.type === "redacted_thinking" && typeof block.data === "string") {
    return { type: "redacted_thinking", data: block.data }
  }

  return undefined
}

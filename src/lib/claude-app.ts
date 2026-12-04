// The public gateway configuration is portable; the desktop app's private applied-profile
// database is not. Provide the public fields for the user to apply through the app or MDM.
import type { CatalogModel } from "~/codex/catalog"
import { isClaudeModelId } from "./models"
import { staticSetup, type PreparedSetup } from "./setup-files"

// Desktop excludes identities containing another vendor marker, even if they also name Claude.
const otherVendorMarker = /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk/i
const supportedIdentity = (id: string) => isClaudeModelId(id) && !otherVendorMarker.test(id)

export const planClaudeDesktop = (baseUrl: string, models: CatalogModel[]): PreparedSetup => {
  const compatible = models.filter(({ id }) => supportedIdentity(id))
  const rejected = models.filter(({ id }) => !supportedIdentity(id)).map(({ id }) => `${id}: unsupported Desktop gateway identity.`)
  const inferenceModels = compatible.map(({ id, capabilities }) => ({
    name: id,
    labelOverride: capabilities?.name?.trim() || id,
    ...((capabilities?.limits?.max_prompt_tokens ?? 0) >= 1_000_000 && { supports1m: true, prefer1m: true }),
  }))
  const gateway = { inferenceProvider: "gateway", inferenceGatewayBaseUrl: baseUrl, inferenceCredentialKind: "static", inferenceModels }
  const steps = inferenceModels.length ? `Apply these Claude Desktop third-party gateway settings: ${JSON.stringify(gateway)}. Enter your relay key (or dummy if unset) as inferenceGatewayApiKey in the client. Reopen Desktop and verify its picker.` : "No selected model is supported by this Desktop gateway."
  return staticSetup({ path: "", status: "manual", detail: [steps, ...rejected].join(" ") })
}

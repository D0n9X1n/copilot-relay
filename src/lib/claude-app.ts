// Only the app can import and activate a portable gateway configuration. Never inspect its stores.
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { CatalogModel } from "~/codex/catalog"
import { PrivateStorePermissionsError, writeDesktopImport } from "./first-original"
import { isClaudeModelId, isRetiredDesktopRoute } from "./models"
import { staticSetup, withVerifiedFiles, type FileOutcome, type PreparedSetup } from "./setup-files"

// Desktop excludes identities containing another vendor marker, even if they also name Claude.
const otherVendorMarker = /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk/i
const supportedIdentity = (id: string) => isClaudeModelId(id) && !isRetiredDesktopRoute(id) && !otherVendorMarker.test(id)

// A profile directory is a hint, not proof of installation or of a configuration loaded by the app.
export const checkDesktopProfile = async (portable: boolean, platform: NodeJS.Platform = process.platform): Promise<PreparedSetup | undefined> => {
  let directory: string | undefined
  if (platform === "darwin") {
    directory = path.join(os.homedir(), "Library", "Application Support", "Claude")
  } else if (platform === "win32" && process.env.APPDATA) {
    const appData = process.env.APPDATA
    // Windows calls a path rooted on the current drive absolute, but it does not identify a drive.
    if (path.win32.isAbsolute(appData) && path.win32.parse(appData).root.length > 1) {
      directory = path.win32.join(appData, "Claude")
    }
  }

  if (directory) {
    const failed = () => staticSetup({ path: "", status: "failed", summary: "Cannot check the Claude Desktop profile.", action: "Check the profile folder and its permissions, then try again." })
    try {
      if (!(await fs.stat(directory)).isDirectory()) {
        return failed()
      }

      await fs.access(directory, fs.constants.R_OK | fs.constants.X_OK)
      return undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return failed()
      }
    }
  }

  return portable ? undefined : staticSetup({
    path: "", status: "skipped", summary: directory ? "No Claude Desktop profile detected." : "Could not locate Claude Desktop settings.",
    action: "Run copilot-relay setup claude-code-app to prepare a portable import.",
  })
}

export const planClaudeDesktop = (baseUrl: string, models: CatalogModel[], apiKey: string): PreparedSetup => {
  const compatible = models.filter(({ id }) => supportedIdentity(id))
  const rejected = models.filter(({ id }) => !supportedIdentity(id))
  const detail = rejected.map(({ id }) => `${id}: unsupported Desktop gateway identity.`).join(" ")
  if (!compatible.length) {
    return staticSetup({
      path: "", status: "skipped", summary: "No compatible Claude models selected.",
      action: "Select a compatible Claude model with copilot-relay models select.", detail,
    })
  }

  const inferenceModels = compatible.map(({ id, capabilities }) => ({
    name: id,
    labelOverride: capabilities?.name?.trim() || id,
    ...((capabilities?.limits?.max_prompt_tokens ?? 0) >= 1_000_000 && { supports1m: true, prefer1m: true }),
  }))
  const content = JSON.stringify({
    $schemaVersion: 2,
    inference: { provider: "gateway", baseUrl, credential: { kind: "static", apiKey: apiKey || "dummy" } },
    models: { discoveryEnabled: false, list: inferenceModels },
  }, null, 2) + "\n"
  const preview: FileOutcome = {
    path: "", status: "manual", summary: "Will prepare a private Desktop import.",
    ...(rejected.length && { omittedModels: rejected.map(({ id, capabilities }) => capabilities?.name?.trim() || id), detail }),
  }
  return {
    ...preview,
    async apply() {
      try {
        const proof = await writeDesktopImport(content)
        return withVerifiedFiles({
          ...preview, path: proof.requestedPath, summary: "Ready to import",
          action: "In Claude Desktop, choose the file shown below: Import configuration → Apply Changes → Relaunch now. Delete it after import.",
          detail: ["The import contains your relay credential. Keep it private.", detail].filter(Boolean).join(" "),
        }, [proof])
      } catch (error) {
        const action = error instanceof PrivateStorePermissionsError ? error.message : "Check the relay imports folder and its permissions, then try again."
        return { path: "", status: "failed", summary: "Could not prepare a private Desktop import.", action }
      }
    },
  }
}

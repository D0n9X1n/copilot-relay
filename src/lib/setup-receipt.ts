// Advisory history, not a check of live client settings. One atomic publication per target lets
// independent setup commands update different targets without merging or losing each other's data.
import { createHash } from "node:crypto"
import path from "node:path"

import { readFileSnapshot, writeFileSnapshot } from "./atomic-file"
import { isSetupTarget } from "./client-setup"
import { canonicalModelId } from "./models"
import { paths } from "./paths"

export type SetupSelectionState = "current" | "stale" | "unknown"

const receiptPath = (target: string): string => {
  if (!isSetupTarget(target)) {
    throw new Error("Unknown setup receipt target.")
  }

  return path.join(paths.appDir, "setup-receipts", `${target}.json`)
}

// A digest preserves order for comparison but cannot disclose model strings pasted from config.
const selectionDigest = (models: readonly string[]): string => {
  const ids = [...new Set(models.map((id) => canonicalModelId(id.trim(), undefined)))]
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex")
}

export const recordSetupSelection = async (target: string, models: readonly string[]): Promise<void> => {
  const snapshot = await readFileSnapshot(receiptPath(target))
  const content = JSON.stringify({ selection: selectionDigest(models) }) + "\n"
  if (snapshot.raw !== content) {
    await writeFileSnapshot(snapshot, content, { ownerOnly: true })
  }
}

export const readSetupSelection = async (target: string, models: readonly string[]): Promise<SetupSelectionState> => {
  try {
    const { raw } = await readFileSnapshot(receiptPath(target))
    const receipt = raw === null ? undefined : JSON.parse(raw)
    if (typeof receipt?.selection !== "string" || !/^[0-9a-f]{64}$/.test(receipt.selection)) {
      return "unknown"
    }

    return receipt.selection === selectionDigest(models) ? "current" : "stale"
  } catch {
    // Missing, unreadable and corrupt receipts prove nothing about the relay or the client.
    return "unknown"
  }
}

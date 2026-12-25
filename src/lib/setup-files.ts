// A prepared edit holds the original bytes and credentials in its closure, never in preview rows.
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { basename, dirname } from "node:path"

import { assertFileSnapshotUnchanged, FileConflictError, readFileSnapshot, writeFileSnapshot, type FileSnapshot } from "./atomic-file"

export type SetupStatus = "applied" | "unchanged" | "manual" | "overridden" | "skipped" | "failed"

export interface FileOutcome {
  path: string
  status: SetupStatus
  summary?: string
  action?: string
  omittedModels?: string[]
  backups?: Array<{ original: string; copy: string }>
  detail?: string
}

export interface VerifiedFile {
  requestedPath: string
  resolvedPath: string
  digest: string
  ownerOnly: boolean
}

const proofs = new WeakMap<FileOutcome, readonly VerifiedFile[]>()
export const verifiedFiles = (outcome: FileOutcome): readonly VerifiedFile[] => proofs.get(outcome) ?? []

export const withVerifiedFiles = <T extends FileOutcome>(outcome: T, files: readonly VerifiedFile[]): T => {
  proofs.set(outcome, files)
  return outcome
}

// Sanitizing or annotating the public outcome must not serialize or discard its disk evidence.
export const carryVerification = <T extends FileOutcome>(source: FileOutcome, result: T): T => {
  const files = proofs.get(source)
  return files ? withVerifiedFiles(result, files) : result
}

export interface PreparedSetup extends FileOutcome {
  apply(): Promise<FileOutcome>
}

export interface SetupFile {
  snapshot: FileSnapshot
  content: string
  ownerOnly?: boolean
}

export const staticSetup = (outcome: FileOutcome): PreparedSetup => ({ ...outcome, apply: async () => ({ ...outcome }) })

// Only messages composed by an adapter may be shown. JSON/TOML parsers and OS errors may quote input.
export class SetupInputError extends Error {}

export const checkClientProfile = async (client: string, configPath: string, force?: boolean): Promise<PreparedSetup | undefined> => {
  try {
    if ((await fs.stat(dirname(configPath))).isDirectory()) {
      return undefined
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (force) {
        return undefined
      }

      return staticSetup({ path: configPath, status: "skipped", summary: `${client} settings not found.`, action: `Install or open ${client} once, then run setup again.` })
    }
  }

  return staticSetup({ path: configPath, status: "failed", summary: `Cannot read ${client} settings.`, action: "Check the settings folder and its permissions, then try again." })
}

const needsPrivateMode = (file: FileSnapshot, ownerOnly?: boolean): boolean =>
  ownerOnly === true && process.platform !== "win32" && (file.mode & 0o777) !== 0o600

const needsWrite = ({ snapshot, content, ownerOnly }: SetupFile): boolean =>
  snapshot.raw !== content || needsPrivateMode(snapshot, ownerOnly)

export const verifySetupFiles = async (outcome: FileOutcome, files: readonly SetupFile[]): Promise<FileOutcome> => {
  // The serialized settings were validated during planning. Reopen every path, including any
  // indirection: seeing those exact bytes verifies disk settings, not a running GUI session.
  const verified: VerifiedFile[] = []
  for (const { snapshot, content, ownerOnly } of files) {
    const reopened = await readFileSnapshot(snapshot.requestedPath)
    if (reopened.resolvedPath !== snapshot.resolvedPath || reopened.raw !== content || needsPrivateMode(reopened, ownerOnly)) {
      throw new FileConflictError()
    }

    verified.push({
      requestedPath: reopened.requestedPath, resolvedPath: reopened.resolvedPath,
      digest: createHash("sha256").update(content, "utf8").digest("hex"), ownerOnly: ownerOnly === true,
    })
  }

  return withVerifiedFiles({ ...outcome }, verified)
}

export const prepareFiles = (path: string, files: SetupFile[], notice?: Partial<Omit<FileOutcome, "path">>): PreparedSetup => {
  const outcome: FileOutcome = { path, status: files.some(needsWrite) ? "applied" : "unchanged", ...notice }
  return {
    ...outcome,
    async apply() {
      const written: string[] = []
      const backups: NonNullable<FileOutcome["backups"]> = []
      try {
        // Preflight even no-op and secondary files before publishing anything in the group.
        for (const { snapshot } of files) {
          await assertFileSnapshotUnchanged(snapshot)
        }

        const changed = files.filter(needsWrite)
        const existing = changed.filter(({ snapshot }) => snapshot.raw !== null)
        if (existing.length) {
          const { saveFirstOriginal, PrivateStorePermissionsError } = await import("./first-original")
          for (const { snapshot } of existing) {
            try {
              const copy = await saveFirstOriginal(snapshot)
              backups.push({ original: snapshot.requestedPath, copy })
            } catch (error) {
              const action = error instanceof PrivateStorePermissionsError ? error.message : "Check that your relay folder and backups are private and writable, then retry after any other setup finishes."
              return {
                path, status: "failed", summary: `Could not back up ${basename(snapshot.requestedPath)}.`, action,
                detail: "The original or its backup could not be verified. No client files written.", ...(backups.length && { backups }),
              }
            }
          }

          for (const { snapshot } of files) {
            await assertFileSnapshotUnchanged(snapshot)
          }
        }

        for (const file of changed) {
          await writeFileSnapshot(file.snapshot, file.content, { ownerOnly: file.ownerOnly })
          written.push(basename(file.snapshot.requestedPath))
        }

        return await verifySetupFiles({ ...outcome, ...(backups.length && { backups }) }, files)
      } catch (error) {
        const reason = error instanceof FileConflictError ? "File changed since preview or during verification." : "Could not read, secure, or publish a settings file."
        const partial = written.length ? ` ${written.length} of ${files.length} files written (${written.join(", ")}); inspect before retrying.` : " No files written."
        return { path, status: "failed", summary: reason + partial, detail: reason + partial, ...(backups.length && { backups }) }
      }
    },
  }
}

// A prepared edit holds the original bytes and credentials in its closure, never in preview rows.
import { basename } from "node:path"

import { assertFileSnapshotUnchanged, FileConflictError, readFileSnapshot, writeFileSnapshot, type FileSnapshot } from "./atomic-file"

export type SetupStatus = "applied" | "unchanged" | "manual" | "overridden" | "skipped" | "failed"

export interface FileOutcome {
  path: string
  status: SetupStatus
  detail?: string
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

const needsPrivateMode = (file: FileSnapshot, ownerOnly?: boolean): boolean =>
  ownerOnly === true && process.platform !== "win32" && (file.mode & 0o777) !== 0o600

const needsWrite = ({ snapshot, content, ownerOnly }: SetupFile): boolean =>
  snapshot.raw !== content || needsPrivateMode(snapshot, ownerOnly)

export const prepareFiles = (path: string, files: SetupFile[], notice?: Pick<FileOutcome, "status" | "detail">): PreparedSetup => {
  const outcome: FileOutcome = { path, status: files.some(needsWrite) ? "applied" : "unchanged", ...notice }
  return {
    ...outcome,
    async apply() {
      const written: string[] = []
      try {
        // Preflight even no-op and secondary files before publishing anything in the group.
        for (const { snapshot } of files) {
          await assertFileSnapshotUnchanged(snapshot)
        }

        for (const file of files.filter(needsWrite)) {
          await writeFileSnapshot(file.snapshot, file.content, { ownerOnly: file.ownerOnly })
          written.push(basename(file.snapshot.requestedPath))
        }

        // The serialized settings were validated during planning. Reopen every path, including any
        // indirection: seeing those exact bytes verifies disk settings, not a running GUI session.
        for (const { snapshot, content, ownerOnly } of files) {
          const reopened = await readFileSnapshot(snapshot.requestedPath)
          if (reopened.resolvedPath !== snapshot.resolvedPath || reopened.raw !== content || needsPrivateMode(reopened, ownerOnly)) {
            throw new FileConflictError()
          }
        }

        return { ...outcome }
      } catch (error) {
        const reason = error instanceof FileConflictError ? "File changed since preview or during verification." : "Could not read, secure, or publish a settings file."
        const partial = written.length ? ` ${written.length} of ${files.length} files written (${written.join(", ")}); inspect before retrying.` : " No files written."
        return { path, status: "failed", detail: reason + partial }
      }
    },
  }
}

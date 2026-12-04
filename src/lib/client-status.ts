import { createHash, createHmac, randomBytes } from "node:crypto"
import type { Stats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import { parse as parseToml } from "smol-toml"

import type { AppConfig } from "./app-config"
import { FileConflictError, writeFileSnapshot, type FileSnapshot } from "./atomic-file"
import { isSetupTarget, setupTargets, type SetupOutcome, type SetupTarget } from "./client-setup"
import { getClaudeConfigPath, getCodexHome, getCopilotProvidersPath } from "./defaults"
import { sameOpenedFile } from "./file-identity"
import { paths } from "./paths"
import type { SetupSelectionState } from "./setup-receipt"

export interface ClientPicksDocument {
  targets: SetupTarget[] | undefined
  snapshot: FileSnapshot
}

const picksPath = path.join(paths.appDir, "client-picks.json")

export class ClientPicksError extends Error {
  constructor() {
    super("Cannot read the saved client choice; it has not been changed.")
    this.name = "ClientPicksError"
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"
const unsafe = () => new Error("Unsafe or invalid client verification data.")

// A system alias above the home (such as /var on macOS) is fine. The home itself and
// every relay-owned component beneath it must be real and not writable by other users.
const localPath = async (file: string, privateStore = false): Promise<string> => {
  const home = path.dirname(paths.appDir)
  if (!path.isAbsolute(home) || process.platform === "win32" && home.startsWith("\\\\")) {
    throw unsafe()
  }

  const relative = path.relative(home, file)
  let current = home
  for (const part of ["", ...relative.split(path.sep)]) {
    current = path.join(current, part)
    let stat: Stats
    try {
      stat = await fs.lstat(current)
    } catch (error) {
      if (!missing(error) || current === home) {
        throw error
      }

      break
    }

    const leaf = current === file
    const safeKind = leaf ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()
    const forbiddenMode = leaf && privateStore ? 0o077 : 0o022
    if (!safeKind || process.platform !== "win32" && (stat.uid !== process.getuid!() || stat.mode & forbiddenMode)) {
      throw unsafe()
    }
  }

  return path.join(await fs.realpath(home), relative)
}

// Open the canonical name once and check the handle before reading. Never reopen a link to read its bytes.
const readChecked = async (requested: string, resolved: string, before: Stats) => {
  if (!before.isFile()) {
    throw unsafe()
  }

  const flags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  const handle = await fs.open(resolved, flags)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || !sameOpenedFile(before, opened) || await fs.realpath(requested) !== resolved) {
      throw unsafe()
    }

    const bytes = await handle.readFile()
    const after = await fs.lstat(resolved)
    if (!sameOpenedFile(after, opened) || after.ctimeMs !== before.ctimeMs || after.size !== bytes.length
      || await fs.realpath(requested) !== resolved) {
      throw unsafe()
    }

    return bytes
  } finally {
    await handle.close()
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const privateSnapshot = async (requestedPath: string): Promise<FileSnapshot> => {
  const resolvedPath = await localPath(requestedPath, true)
  let stat: Stats
  try {
    stat = await fs.lstat(resolvedPath)
  } catch (error) {
    if (!missing(error)) {
      throw error
    }

    return { requestedPath, resolvedPath, raw: null, identity: null, mode: 0o600 }
  }

  const raw = utf8.decode(await readChecked(requestedPath, resolvedPath, stat))
  if (await localPath(requestedPath, true) !== resolvedPath) {
    throw unsafe()
  }

  const { dev, ino, size, mtimeMs, ctimeMs } = stat
  return { requestedPath, resolvedPath, raw, identity: { dev, ino, size, mtimeMs, ctimeMs }, mode: stat.mode & 0o777 }
}

const publish = async (snapshot: FileSnapshot, value: unknown): Promise<void> => {
  if (await localPath(snapshot.requestedPath, true) !== snapshot.resolvedPath) {
    throw new FileConflictError()
  }

  await writeFileSnapshot(snapshot, JSON.stringify(value) + "\n", { ownerOnly: true })
}

const parsePicks = (raw: string | null): SetupTarget[] | undefined => {
  if (raw === null) {
    return undefined
  }

  const value: unknown = JSON.parse(raw)
  if (!record(value) || Object.keys(value).length !== 1 || !Array.isArray(value.targets)
    || !value.targets.every((item) => typeof item === "string" && isSetupTarget(item))
    || new Set(value.targets).size !== value.targets.length) {
    throw new ClientPicksError()
  }

  return value.targets
}

export const readClientPicks = async (): Promise<ClientPicksDocument> => {
  try {
    const snapshot = await privateSnapshot(picksPath)
    return { targets: parsePicks(snapshot.raw), snapshot }
  } catch {
    throw new ClientPicksError()
  }
}

export const saveClientPicks = async ({ snapshot }: ClientPicksDocument, scope: readonly SetupTarget[], picked: readonly SetupTarget[]): Promise<void> => {
  if (snapshot.requestedPath !== picksPath || !scope.every(isSetupTarget) || !picked.every((target) => scope.includes(target))) {
    throw new Error("Invalid client choice or scope.")
  }

  const previous = parsePicks(snapshot.raw)
  const targets = setupTargets.filter((target) => scope.includes(target) ? picked.includes(target) : previous?.includes(target))
  await publish(snapshot, { targets })
}

export type ClientDiskState = "match" | "changed" | "missing" | "unreadable" | "profile-changed" | "selection-changed" | "unverified" | "import-ready" | "in-app" | "overridden" | "failed"

export interface ClientStatusReport {
  choice: "saved" | "unrecorded" | "unreadable"
  picked: { target: SetupTarget; state: ClientDiskState }[]
  unpicked: SetupTarget[]
  previous: SetupTarget[]
}

interface Destination {
  role: "settings" | "providers" | "config" | "catalog" | "import"
  path: string
  ownerOnly: boolean
}

const importNamePattern = /^claude-desktop-[0-9a-f]{64}\.json$/
const destinations = (target: SetupTarget, importName?: string): Destination[] => {
  switch (target) {
    case "claude-code-cli": return [{ role: "settings", path: path.resolve(getClaudeConfigPath()), ownerOnly: true }]
    case "copilot-cli": return [{ role: "providers", path: getCopilotProvidersPath(), ownerOnly: true }]
    case "codex-app":
    case "codex-cli": return [
      { role: "config", path: path.resolve(getCodexHome(), "config.toml"), ownerOnly: true },
      { role: "catalog", path: paths.codexCatalogPath, ownerOnly: false },
    ]
    case "claude-code-app": return importName ? [{ role: "import", path: path.join(paths.appDir, "imports", importName), ownerOnly: true }] : []
    case "copilot-app": return []
  }
}

interface VerifiedFile {
  requestedPath: string
  resolvedPath: string
  digest: string
  ownerOnly: boolean
}

type Outcome = Pick<SetupOutcome, "status"> & Partial<Pick<SetupOutcome, "path" | "summary" | "action">>
const statuses = ["applied", "unchanged", "manual", "overridden", "skipped", "failed"] as const
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
// A fresh salt per receipt avoids a reusable verifier for either the key or a predictable
// settings file containing it. Domain tags keep context, file roles, paths and bytes distinct.
const fingerprint = (salt: string, domain: string, ...fields: unknown[]) =>
  createHmac("sha256", Buffer.from(salt, "hex")).update(JSON.stringify([domain, ...fields])).digest("hex")
const contextHash = (salt: string, { models, host, port, apiKey, claudeUpstreamApi, copilotBaseUrl }: AppConfig) =>
  fingerprint(salt, "context", models, host, port, apiKey, claudeUpstreamApi, copilotBaseUrl)
const fileHash = (salt: string, dest: Destination, field: "requested" | "resolved" | "digest", value: string) =>
  fingerprint(salt, field, dest.role, dest.ownerOnly, value)
const receiptPath = (target: SetupTarget) => path.join(paths.appDir, "client-verifications", `${target}.json`)

interface FileStamp {
  role: Destination["role"]
  requested: string
  resolved: string
  digest: string
}

interface Receipt {
  target: SetupTarget
  status: SetupOutcome["status"]
  salt: string
  context: string
  files: FileStamp[]
  importName?: string
}

// The only path fragment accepted from disk is a Desktop export's strictly limited basename.
// All remaining locations, roles and mode requirements are derived from the current client profile.
const validReceipt = (value: unknown, target: SetupTarget): value is Receipt => {
  if (!record(value) || value.target !== target || !isDigest(value.salt) || !isDigest(value.context) || !statuses.some((status) => value.status === status)
    || !Array.isArray(value.files) || Object.keys(value).some((key) => !["target", "status", "salt", "context", "files", "importName"].includes(key))) {
    return false
  }

  const name = value.importName
  if (name !== undefined && (target !== "claude-code-app" || typeof name !== "string" || !importNamePattern.test(name))) {
    return false
  }

  const expected = destinations(target, name)
  if (!value.files.length) {
    return name === undefined && value.status !== "applied" && value.status !== "unchanged"
  }

  if (value.status === "failed" || value.status === "skipped" || value.status === "manual" && target !== "claude-code-app") {
    return false
  }

  return value.files.length === expected.length && value.files.every((file: unknown, index: number) => record(file)
    && Object.keys(file).length === 4 && file.role === expected[index].role
    && isDigest(file.requested) && isDigest(file.resolved) && isDigest(file.digest))
}

export const recordClientVerification = async (target: SetupTarget, config: AppConfig, outcome: Outcome, files: readonly VerifiedFile[]): Promise<void> => {
  if (!isSetupTarget(target)) {
    throw unsafe()
  }

  const importName = target === "claude-code-app" && files.length ? path.basename(files[0].requestedPath) : undefined
  if (importName !== undefined && !importNamePattern.test(importName)) {
    throw unsafe()
  }

  const expected = destinations(target, importName)
  const salt = randomBytes(32).toString("hex")
  const stamps: FileStamp[] = []
  if (files.length) {
    if (files.length !== expected.length || new Set(files.map((file) => file.resolvedPath)).size !== files.length) {
      throw unsafe()
    }

    for (const dest of expected) {
      const file = files.find((item) => item.requestedPath === dest.path)
      if (!file || file.ownerOnly !== dest.ownerOnly || !path.isAbsolute(file.resolvedPath) || !isDigest(file.digest)
        || dest.role === "import" && (importName !== `claude-desktop-${file.digest}.json` || await localPath(dest.path) !== file.resolvedPath)) {
        throw unsafe()
      }

      stamps.push({
        role: dest.role, requested: fileHash(salt, dest, "requested", dest.path),
        resolved: fileHash(salt, dest, "resolved", file.resolvedPath), digest: fileHash(salt, dest, "digest", file.digest),
      })
    }
  }

  const receipt: Receipt = { target, status: outcome.status, salt, context: contextHash(salt, config), files: stamps, ...(importName && { importName }) }
  if (!validReceipt(receipt, target)) {
    throw unsafe()
  }

  await publish(await privateSnapshot(receiptPath(target)), receipt)
}

interface Observation {
  digest: string
  mode: number
  valid: () => boolean
}

// Status checks the shape of the known documents, not whether the client will use them.
const validDocument = (role: Destination["role"], value: unknown): boolean => {
  if (!record(value)) {
    return false
  }

  switch (role) {
    case "providers": return (value.providers === undefined || Array.isArray(value.providers)
      && value.providers.every((row) => record(row) && typeof row.name === "string"))
      && (value.models === undefined || Array.isArray(value.models)
        && value.models.every((row) => record(row) && typeof row.provider === "string" && typeof row.id === "string"))
    case "settings": return (value.env === undefined || record(value.env)) && (value.model === undefined || typeof value.model === "string")
      && (value.modelPicker === undefined || record(value.modelPicker) && (value.modelPicker.options === undefined || Array.isArray(value.modelPicker.options)
        && value.modelPicker.options.every((row) => record(row) && typeof row.model === "string")))
    case "catalog": return Array.isArray(value.models) && value.models.every((row) => record(row) && typeof row.slug === "string")
    default: return true
  }
}

const validBytes = (role: Destination["role"], bytes: Buffer): boolean => {
  try {
    const raw = utf8.decode(bytes)
    const parsed: unknown = role === "config" ? parseToml(raw, { integersAsBigInt: "asNeeded" }) : JSON.parse(raw)
    return validDocument(role, parsed)
  } catch {
    return false
  }
}

const inspectFile = async (dest: Destination, resolved: string): Promise<Observation> => {
  const stat = await fs.lstat(resolved)
  const bytes = await readChecked(dest.path, resolved, stat)
  // A verified digest already proves the bytes were validated. Decode and parse only if a
  // target needs a new check, sharing that result between the CLI and app for this report.
  let valid: boolean | undefined
  return { digest: hash(bytes), mode: stat.mode & 0o777, valid: () => valid ??= validBytes(dest.role, bytes) }
}

// Only resolve a dangling link's destination name; never read it to decide whether it moved.
const missingState = async (dest: Destination, salt?: string, baseline?: FileStamp): Promise<ClientDiskState> => {
  if (salt && baseline) {
    const parent = await fs.realpath(path.dirname(dest.path)).catch(() => undefined)
    if (parent) {
      const entry = await fs.lstat(dest.path).catch((error: unknown) => {
        if (!missing(error)) {
          throw error
        }
      })
      const link = entry?.isSymbolicLink() ? await fs.readlink(dest.path) : path.basename(dest.path)
      const intended = path.resolve(parent, link)
      const directory = await fs.realpath(path.dirname(intended)).catch(() => undefined)
      if (directory && baseline.resolved !== fileHash(salt, dest, "resolved", path.join(directory, path.basename(intended)))) {
        return "profile-changed"
      }
    }
  }

  return "missing"
}

const checkTarget = async (target: SetupTarget, config: AppConfig, checked: Map<string, Promise<Observation>>): Promise<ClientDiskState> => {
  const { raw } = await privateSnapshot(receiptPath(target))
  const receipt: unknown = raw === null ? undefined : JSON.parse(raw)
  if (receipt !== undefined && !validReceipt(receipt, target)) {
    return "unreadable"
  }

  const expected = destinations(target, receipt?.importName)
  if (receipt?.files.some((stamp, i) => stamp.requested !== fileHash(receipt.salt, expected[i], "requested", expected[i].path))) {
    return "profile-changed"
  }

  let changed = false
  for (const [i, dest] of expected.entries()) {
    const stamp = receipt?.files[i]
    let resolved: string
    try {
      if (dest.role === "import") {
        await localPath(dest.path)
      }

      resolved = await fs.realpath(dest.path)
    } catch (error) {
      return missing(error) ? missingState(dest, receipt?.salt, stamp) : "unreadable"
    }

    if (receipt && stamp && stamp.resolved !== fileHash(receipt.salt, dest, "resolved", resolved)) {
      return "profile-changed"
    }

    const key = JSON.stringify([dest.role, dest.path, resolved])
    const pending = checked.get(key) ?? inspectFile(dest, resolved)
    checked.set(key, pending)
    const observation = await pending
    if (receipt && stamp) {
      const sameBytes = stamp.digest === fileHash(receipt.salt, dest, "digest", observation.digest)
      const privateMode = !dest.ownerOnly || process.platform === "win32" || observation.mode === 0o600
      if (!sameBytes && !observation.valid()) {
        return "unreadable"
      }

      changed ||= !sameBytes || !privateMode
    } else if (!observation.valid()) {
      return "unreadable"
    }
  }

  // Shared files may have been rewritten for another target. Only this target's own
  // receipt establishes which relay settings it was verified for.
  if (receipt && receipt.context !== contextHash(receipt.salt, config)) {
    return "selection-changed"
  }

  if (changed) {
    return "changed"
  }

  if (receipt?.status === "failed" || receipt?.status === "overridden") {
    return receipt.status
  }

  if (receipt?.importName) {
    return "import-ready"
  }

  if (!expected.length) {
    return "in-app"
  }

  return receipt?.files.length ? "match" : "unverified"
}

export const readClientStatus = async (config: AppConfig, history: Record<string, SetupSelectionState>): Promise<ClientStatusReport> => {
  let targets: SetupTarget[] | undefined
  try {
    targets = (await readClientPicks()).targets
  } catch {
    return { choice: "unreadable", picked: [], unpicked: [], previous: [] }
  }

  if (!targets) {
    const previous = setupTargets.filter((target) => history[target] === "current" || history[target] === "stale")
    return { choice: "unrecorded", picked: [], unpicked: [], previous }
  }

  const checked = new Map<string, Promise<Observation>>()
  const picked = await Promise.all(targets.map(async (target) => {
    const state = await checkTarget(target, config, checked).catch(() => "unreadable" as const)
    return { target, state }
  }))
  return { choice: "saved", picked, unpicked: setupTargets.filter((target) => !targets.includes(target)), previous: [] }
}

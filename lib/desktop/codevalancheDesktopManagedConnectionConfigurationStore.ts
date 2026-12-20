import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { createExclusiveFileSync, moveEntrySync, openLockFileSync, writeToDescriptorSync } from "../../desktop/bridge/durable-file-io.mjs"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { z } from "zod"
import { CodevalancheConnectionInstanceIdSchema } from "../ai/codevalancheConnectionsContracts.ts"
import { ensureCodevalancheDesktopPrivateDirectory } from "./codevalancheDesktopPrivateDirectory.ts"
import { isCodevalancheFileLockTokenOwnerAlive } from "../agent/codevalancheFileLock.ts"

const Revision = z.number().int().nonnegative().safe()
const Source = z.string().regex(/^(?:slot:(?:codex-primary|claude-primary|gemini-primary|zcode-primary|kimi-primary|creator-local|lmstudio|openai-compatible-local)|profile:(?:codex|claude-code):acct_[a-f0-9]{8})$/u)
export const CodevalancheManagedConnectionConfigurationRecordSchema = z.object({
  connectionId: CodevalancheConnectionInstanceIdSchema, sourceKey: Source, revision: Revision,
  label: z.string().max(256).nullable(), enabledForNewRuns: z.boolean(), detached: z.boolean(),
  policyRevision: Revision.optional(),
}).strict()
export type CodevalancheManagedConnectionConfigurationRecord = z.infer<typeof CodevalancheManagedConnectionConfigurationRecordSchema>
const Anchor = z.object({ schemaVersion: z.literal(1), storeId: z.string().uuid() }).strict()
const State = Anchor.extend({
  entries: z.array(CodevalancheManagedConnectionConfigurationRecordSchema).max(1024),
  requests: z.array(z.object({ requestId: z.string().uuid(), fingerprint: z.string().max(1024), connectionId: CodevalancheConnectionInstanceIdSchema }).strict()).max(256),
}).strict().refine(value => new Set(value.entries.map(row => row.connectionId)).size === value.entries.length
  && new Set(value.entries.map(row => row.sourceKey)).size === value.entries.length
  && new Set(value.requests.map(row => row.requestId)).size === value.requests.length)
type Store = z.infer<typeof State>
export type CodevalancheManagedConnectionConfigurationSnapshot = Readonly<{
  state: "legacy" | "current" | "invalid"
  entries: readonly CodevalancheManagedConnectionConfigurationRecord[]
}>
const unavailable = () => new Error("managed_configuration_unavailable")
const samePath = (left: string, right: string) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
function realDirectory(directory: string) {
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync(directory), path.resolve(directory))) throw unavailable()
}
function paths(env: Record<string, string | undefined>) {
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userData || !path.isAbsolute(userData)) throw unavailable()
  realDirectory(userData)
  return { userData, root: path.join(userData, "managed-connection-configuration"), anchor: path.join(userData, "managed-connection-configuration.anchor.json") }
}
/** Write-side doors (the source fence, a policy mutation) may create the declared root itself; reads never do. */
function writablePaths(env: Record<string, string | undefined>) {
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (userData && path.isAbsolute(userData) && !exists(userData)) {
    try { mkdirSync(userData, { recursive: true, mode: 0o700 }) } catch { throw unavailable() }
  }
  return paths(env)
}
function exists(file: string) {
  try { lstatSync(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw unavailable() }
}
function readJson(file: string): unknown {
  let descriptor: number | undefined
  try {
    const before = lstatSync(file, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1) || before.size > BigInt(512 * 1024)) throw unavailable()
    descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(descriptor, { bigint: true })
    if (before.dev !== opened.dev || before.ino !== opened.ino || opened.nlink !== BigInt(1)) throw unavailable()
    const value: unknown = JSON.parse(readFileSync(descriptor, "utf8"))
    const after = lstatSync(file, { bigint: true })
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== BigInt(1)) throw unavailable()
    return value
  } catch { throw unavailable() } finally { if (descriptor !== undefined) closeSync(descriptor) }
}
function readStore(env: Record<string, string | undefined>): Store | null {
  // A declared user-data root that does not exist yet holds no policy record at all: that is the
  // legacy (nothing configured) answer, not tampering. Any other lstat failure still fails closed.
  const declared = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (declared && path.isAbsolute(declared) && !exists(declared)) return null
  const location = paths(env)
  const hasAnchor = exists(location.anchor), hasRoot = exists(location.root)
  if (!hasAnchor && !hasRoot) return null
  if (!hasRoot) throw unavailable()
  realDirectory(location.root)
  const file = path.join(location.root, "state.json")
  if (!hasAnchor && !exists(file)) return null
  if (!hasAnchor || !exists(file)) throw unavailable()
  const anchor = Anchor.safeParse(readJson(location.anchor)), state = State.safeParse(readJson(file))
  if (!anchor.success || !state.success || state.data.storeId !== anchor.data.storeId) throw unavailable()
  paths(env); realDirectory(location.root)
  return state.data
}
export function readCodevalancheDesktopManagedConnectionConfiguration(env: Record<string, string | undefined> = process.env): CodevalancheManagedConnectionConfigurationSnapshot {
  // No declared root is the pre-metadata legacy case; no fallback home is consulted.
  if (!env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()) return { state: "legacy", entries: [] }
  try {
    const value = readStore(env)
    return { state: value ? "current" : "legacy", entries: value?.entries ?? [] }
  } catch { return { state: "invalid", entries: [] } }
}
export function isCodevalancheDesktopManagedConnectionDetached(connectionId: string, env: Record<string, string | undefined> = process.env): boolean {
  const value = readCodevalancheDesktopManagedConnectionConfiguration(env)
  return value.state === "current" && value.entries.some(row => row.connectionId === connectionId && row.detached)
}
function writeExclusive(file: string, value: unknown) {
  createExclusiveFileSync(file, JSON.stringify(value) + "\n", { mode: 0o600 })
}

/** An ownerless lock (written before owners were recorded) older than this has no live holder. */
const OWNERLESS_LOCK_ABANDONED_MS = 30_000

/**
 * Exclusive create of a lock that names its holder. A lock left behind by a
 * process that died (crash, kill, power loss) is taken over once, after its
 * holder is proven gone; a live or unknown holder keeps it, so two writers
 * can never both hold one.
 */
function openOwnedLock(file: string): number {
  for (let attempt = 0; ; attempt++) {
    try {
      const descriptor = openLockFileSync(file, "wx", 0o600)
      try { writeToDescriptorSync(descriptor, `${process.pid}:${Date.now()}:${randomUUID()}\n`) } catch {
        // Held without an owner line: recovered by age.
        return descriptor
      }
      return descriptor
    } catch (error) {
      if (attempt > 0 || (error as NodeJS.ErrnoException).code !== "EEXIST" || !removeAbandonedLock(file)) {
        throw new Error("managed_configuration_pending")
      }
    }
  }
}

function removeAbandonedLock(file: string): boolean {
  try {
    const seen = lstatSync(file, { bigint: true })
    if (!seen.isFile() || seen.nlink !== BigInt(1)) return false
    const token = readFileSync(file, "utf8").trim()
    const pid = Number(token.split(":")[0])
    if (Number.isInteger(pid) && pid > 0) {
      if (isCodevalancheFileLockTokenOwnerAlive(token)) return false
    } else if (Date.now() - Number(seen.mtimeMs) <= OWNERLESS_LOCK_ABANDONED_MS) {
      return false
    }
    // Only the exact file judged abandoned; a lock re-taken meanwhile stays.
    const current = lstatSync(file, { bigint: true })
    if (current.dev !== seen.dev || current.ino !== seen.ino) return false
    unlinkSync(file)
    return true
  } catch { return false }
}

/** Exact source mutex. Policy mutations and a fresh native input cannot cross. */
export function acquireCodevalancheDesktopManagedConnectionSourceFence(env: Record<string, string | undefined>, sourceKey: string): () => void {
  Source.parse(sourceKey)
  const location = writablePaths(env)
  const file = path.join(location.userData, "managed-connection-source-" + createHash("sha256").update(sourceKey).digest("hex") + ".lock")
  let descriptor: number
  descriptor = openOwnedLock(file)
  const owned = fstatSync(descriptor, { bigint: true })
  return () => {
    closeSync(descriptor)
    try {
      paths(env)
      const current = lstatSync(file, { bigint: true })
      if (current.dev === owned.dev && current.ino === owned.ino && current.nlink === BigInt(1)) unlinkSync(file)
    } catch { /* An unknown/replaced owner is never removed. */ }
  }
}

/** Exclusive private lock + atomic replacement; never repairs or replaces malformed state. */
export async function mutateCodevalancheDesktopManagedConnectionConfiguration<T>(
  env: Record<string, string | undefined>,
  mutate: (state: Store) => { changed: boolean; value: T },
  options: { sourceKey?: string } = {},
): Promise<T> {
  const location = writablePaths(env)
  if (exists(location.root)) realDirectory(location.root)
  else mkdirSync(location.root)
  await ensureCodevalancheDesktopPrivateDirectory(location.root)
  paths(env); realDirectory(location.root)
  const releaseSource = options.sourceKey ? acquireCodevalancheDesktopManagedConnectionSourceFence(env, options.sourceKey) : () => {}
  const lock = path.join(location.root, "writer.lock")
  let lockDescriptor: number
  try { lockDescriptor = openOwnedLock(lock) } catch (error) { releaseSource(); throw error }
  const ownedLock = fstatSync(lockDescriptor, { bigint: true })
  const temp = path.join(location.root, "state." + randomUUID() + ".tmp")
  try {
    const prior = readStore(env)
    const state: Store = prior ? structuredClone(prior) : { schemaVersion: 1, storeId: randomUUID(), entries: [], requests: [] }
    const result = mutate(state)
    if (!result.changed) return result.value
    State.parse(state)
    // Anchor first: an interrupted first write cannot turn a lost policy into legacy defaults.
    if (!prior) writeExclusive(location.anchor, { schemaVersion: 1, storeId: state.storeId })
    writeExclusive(temp, state)
    paths(env); realDirectory(location.root)
    if (prior) {
      const current = readStore(env)
      if (!current || JSON.stringify(current) !== JSON.stringify(prior)) throw unavailable()
    }
    moveEntrySync(temp, path.join(location.root, "state.json"))
    return result.value
  } finally {
    try { unlinkSync(temp) } catch { /* This operation's unique staging file only. */ }
    closeSync(lockDescriptor)
    try {
      const current = lstatSync(lock, { bigint: true })
      if (current.dev === ownedLock.dev && current.ino === ownedLock.ino && current.nlink === BigInt(1)) unlinkSync(lock)
    } catch { /* Never remove an unknown replacement lock. */ }
    releaseSource()
  }
}

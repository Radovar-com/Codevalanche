import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { createExclusiveFileSync } from "../../desktop/bridge/durable-file-io.mjs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isCodevalancheConnectionInstanceId } from "../ai/codevalancheConnectionIdentity.ts"
import { ensureCodevalancheDesktopPrivateDirectory } from "./codevalancheDesktopPrivateDirectory.ts"

/** Locators only. Registration in this list never means a source is configured. */
export const CODEVALANCHE_CONFIGURED_NATIVE_SLOTS = ["codex-primary", "claude-primary", "gemini-primary", "zcode-primary", "kimi-primary", "creator-local", "lmstudio", "openai-compatible-local"] as const
export type CodevalancheConfiguredNativeSlot = (typeof CODEVALANCHE_CONFIGURED_NATIVE_SLOTS)[number]
export type CodevalancheConfiguredNativeSlotIdentityResult = {
  identities: Partial<Record<CodevalancheConfiguredNativeSlot, string>>
  unresolved: CodevalancheConfiguredNativeSlot[]
}
const STORE_DIRECTORY = "configured-connection-identities"

function isSlot(value: unknown): value is CodevalancheConfiguredNativeSlot {
  return typeof value === "string" && (CODEVALANCHE_CONFIGURED_NATIVE_SLOTS as readonly string[]).includes(value)
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

function realDirectory(directory: string): boolean {
  try {
    const stat = lstatSync(directory)
    return stat.isDirectory() && !stat.isSymbolicLink() && samePath(realpathSync(directory), path.resolve(directory))
  } catch { return false }
}

/** A declared app root, never a renderer-supplied filename or fallback home. */
function storeRoot(env: Record<string, string | undefined>, allowMissing = false): string | null {
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userData || !path.isAbsolute(userData) || !realDirectory(userData)) return null
  const root = path.join(userData, STORE_DIRECTORY)
  if (realDirectory(root)) return root
  if (allowMissing) {
    try { lstatSync(root) } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root }
  }
  return null
}

/** Pure observation: no ACL change, file creation, UUID generation or discovery. */
export function readConfiguredNativeSlotIdentity(slot: CodevalancheConfiguredNativeSlot, env: Record<string, string | undefined> = process.env): string | null {
  if (!isSlot(slot)) return null
  const root = storeRoot(env)
  if (!root) return null
  const file = path.join(root, `${slot}.json`)
  let descriptor: number | undefined
  try {
    const before = lstatSync(file, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1) || before.size > BigInt(4096)) return null
    descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(descriptor, { bigint: true })
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== BigInt(1)) return null
    const value: unknown = JSON.parse(readFileSync(descriptor, "utf8"))
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (Object.keys(record).sort().join(",") !== "configuredConnectionId,schemaVersion,slot"
      || record.schemaVersion !== 1 || record.slot !== slot || !isCodevalancheConnectionInstanceId(record.configuredConnectionId)) return null
    const after = lstatSync(file, { bigint: true })
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== BigInt(1) || storeRoot(env) !== root) return null
    return record.configuredConnectionId
  } catch { return null }
  finally { if (descriptor !== undefined) closeSync(descriptor) }
}

function syncDirectory(root: string): void {
  let descriptor: number | undefined
  try { descriptor = openSync(root, "r"); fsyncSync(descriptor) } catch { /* Directory flush is best effort on Windows. */ }
  finally { if (descriptor !== undefined) closeSync(descriptor) }
}

function ensureSlot(slot: CodevalancheConfiguredNativeSlot, env: Record<string, string | undefined>, root: string): string | null {
  const existing = readConfiguredNativeSlotIdentity(slot, env)
  if (existing) return existing
  const file = path.join(root, `${slot}.json`)
  try { lstatSync(file); return null } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null }
  const configuredConnectionId = `cvconn_${randomUUID()}`
  const temp = `${file}.tmp.${process.pid}.${randomUUID()}`
  try {
    createExclusiveFileSync(temp, `${JSON.stringify({ schemaVersion: 1, slot, configuredConnectionId })}\n`, { mode: 0o600 })
    if (storeRoot(env) !== root) return null
    // Publish complete bytes exclusively; never replace another owner's ID.
    linkSync(temp, file)
    unlinkSync(temp)
    syncDirectory(root)
  } catch {
    // A competing ensure may already have published the same slot: read whichever ID won.
    return readConfiguredNativeSlotIdentity(slot, env)
  } finally {
    try { unlinkSync(temp) } catch { /* Only this ensure's unique staging name. */ }
  }
  return readConfiguredNativeSlotIdentity(slot, env)
}

/**
 * Explicit source-owner mutation. The caller alone decides which actual source
 * or explicit setup intent exists; this helper never probes or assumes one.
 */
export async function ensureConfiguredNativeSlotIdentities(slots: readonly CodevalancheConfiguredNativeSlot[], env: Record<string, string | undefined> = process.env): Promise<CodevalancheConfiguredNativeSlotIdentityResult> {
  if (!Array.isArray(slots) || !slots.every(isSlot)) throw new Error("configured_native_slot_invalid")
  const requested = [...new Set(slots)]
  const result: CodevalancheConfiguredNativeSlotIdentityResult = { identities: {}, unresolved: [] }
  if (requested.length === 0) return result
  const root = storeRoot(env, true)
  if (!root) return { identities: {}, unresolved: requested }
  try { await ensureCodevalancheDesktopPrivateDirectory(root) } catch { return { identities: {}, unresolved: requested } }
  if (storeRoot(env) !== root) return { identities: {}, unresolved: requested }
  for (const slot of requested) {
    let identity = ensureSlot(slot, env, root)
    // A second process can see complete bytes between exclusive publication
    // and unlink of its staging name. Wait briefly, keeping linked files inert.
    for (let retry = 0; identity === null && retry < 25; retry++) {
      try {
        const pending = lstatSync(path.join(root, `${slot}.json`), { bigint: true })
        if (!pending.isFile() || pending.isSymbolicLink() || pending.nlink < BigInt(2)) break
      } catch { break }
      await delay(10)
      identity = readConfiguredNativeSlotIdentity(slot, env)
    }
    if (identity) result.identities[slot] = identity
    else result.unresolved.push(slot)
  }
  return result
}

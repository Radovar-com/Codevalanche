import { createHash, randomUUID } from "node:crypto"
import { rename, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { normalizeCodexApplicationContextCheckpoint, type CodexApplicationContextCheckpoint } from "../codexCliApplicationContextCheckpoint.ts"
import { throwIfAborted } from "../../ai/abort.ts"
import {
  renameWithTransientRetry,
  quarantineUnreadableFile,
  syncFileDirectory,
  isStagingFallbackError,
  privateStagingDirectoryFor,
  stagedTempPath,
} from "../../../desktop/bridge/durable-file-io.mjs"
import {
  type CodevalancheAccountIdentity,
} from "../../ai/codevalancheProviderContracts.ts"
import { deriveCodevalancheProviderConnection } from "../../ai/codevalancheProviderConnectionDerivation.ts"
import {
  codevalancheDesktopWindowsDotRoot,
  resolveCodevalancheDesktopPlatformUserDataRoot,
  type CodevalancheDesktopUserDataRootDeps,
} from "../codevalancheDesktopUserDataRoot.ts"
import {
  resolveCodevalanchePersistedProviderDriverId,
  type CodevalancheProviderDriverId,
} from "../../ai/providerIdentity.ts"
type CodevalancheCodexCliUsageCheckpoint = {
  readonly format: "codevalanche.codex_cli.usage_checkpoint.v1"
  readonly input_tokens: number
  readonly cached_input_tokens: number
  readonly cache_write_input_tokens?: number
  readonly output_tokens: number
  readonly reasoning_output_tokens: number
}

/**
 * What a caller must name before it may claim a persisted Codex thread.
 *
 * A thread id is issued by one account, holding one credential, running one
 * model, out of one CODEX_HOME. v1 remembered none of that, so a stored thread
 * was resumable under a different account, a rotated credential, a different
 * model and the *other* CODEX_HOME the app-server fallback loop tries second.
 * This is the evidence that closes it.
 */
export type CodevalancheDesktopCodexThreadIdentity = {
  /** The provider account, as already named by the shared provider contract. */
  readonly account: CodevalancheAccountIdentity
  /** The model the thread runs under. Part of the key: switching model starts fresh. */
  readonly modelId: string
  /** Absolute path of the CODEX_HOME that issues or claims the thread. Never persisted. */
  readonly codexHome: string
  /** Native connection identity supplied by the server-owned runtime producer. */
  readonly connectionId?: string
}

/**
 * The derived, non-invertible identity persisted beside a thread id.
 *
 * Every component is either an opaque digest or a public identifier. No token,
 * no refresh token, no auth-file contents and no filesystem path can reach the
 * store through here, which is what makes the record safe to leave on disk.
 */
export type CodevalancheDesktopCodexThreadBinding = {
  /** Opaque account handle, consumed from `deriveCodevalancheProviderConnection`. */
  readonly connectionId: string
  /** The driver that account belongs to. Public vocabulary, not a secret. */
  readonly driverId: CodevalancheProviderDriverId
  /** Digest of `CodevalancheAccountIdentity.credentialScope`: answers "has it rotated". */
  readonly credentialFingerprint: string
  /** Model id, verbatim and case-sensitive. */
  readonly modelId: string
  /** Digest of the normalized CODEX_HOME that issued the thread, never the path. */
  readonly codexHomeId: string
}

export type CodevalancheDesktopCodexThreadRecord = {
  readonly workspaceId: string
  readonly conversationId: string
  /** The identity that issued this thread, or null for a legacy v1 record that names none. */
  readonly binding: CodevalancheDesktopCodexThreadBinding | null
  readonly threadId: string
  readonly usageCheckpoint?: CodevalancheCodexCliUsageCheckpoint
  readonly applicationContext?: CodexApplicationContextCheckpoint
  readonly updatedAt: string
}

export type CodevalancheDesktopCodexUsageCheckpoint = CodevalancheCodexCliUsageCheckpoint

/** Why a stored record may not be resumed by the caller that asked for it. */
type CodevalancheDesktopCodexThreadRefusal =
  /** Nothing is stored for this workspace + conversation. */
  | "absent"
  /** The stored record names no identity, so no named caller may claim it. */
  | "unbound_record"
  /** The stored record names an identity the caller did not. */
  | "unclaimed_identity"
  /** Both name an identity, and they differ. */
  | "identity_mismatch"

export type CodevalancheDesktopCodexThreadLookup = {
  /** Every record persisted for this workspace + conversation, whichever identity issued it. */
  readonly stored: readonly CodevalancheDesktopCodexThreadRecord[]
  /** The one record this caller's identity may resume, or null. */
  readonly resumable: CodevalancheDesktopCodexThreadRecord | null
  /** Null exactly when `resumable` is set. */
  readonly refusal: CodevalancheDesktopCodexThreadRefusal | null
}

type CodevalancheDesktopCodexThreadStoreDocument = {
  readonly format: "codevalanche.desktop.codex_threads.v2"
  readonly records: readonly CodevalancheDesktopCodexThreadRecord[]
  readonly unreadable?: true
}

export type CodevalancheDesktopCodexThreadStoreEnv = {
  CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH?: string
  CODEVALANCHE_DESKTOP_USER_DATA_DIR?: string
  LOCALAPPDATA?: string
  APPDATA?: string
  HOME?: string
  USERPROFILE?: string
} & Record<string, string | undefined>

const CODEX_THREAD_STORE_FORMAT: CodevalancheDesktopCodexThreadStoreDocument["format"] =
  "codevalanche.desktop.codex_threads.v2"
/** Still readable, never written again. A v1 record carries no identity evidence. */
const CODEX_THREAD_STORE_FORMAT_LEGACY = "codevalanche.desktop.codex_threads.v1"
const CREDENTIAL_FINGERPRINT_DOMAIN = "codevalanche.desktop.codex_thread_store/credential-scope/v1"
const CODEX_HOME_ID_DOMAIN = "codevalanche.desktop.codex_thread_store/codex-home/v1"
const UNBOUND_BINDING_KEY = "unbound"
let storeMutationTail = Promise.resolve()

type CodevalancheDesktopCodexThreadStoreMutationIo = {
  signal?: AbortSignal
  readText: (filePath: string) => Promise<string>
  writeText: (filePath: string, text: string) => Promise<void>
  ensureDir?: (dirPath: string) => Promise<void>
  renameFile?: (sourcePath: string, destinationPath: string) => Promise<void>
  removeFile?: (filePath: string) => Promise<void>
}

/** What a caller names about itself. Optional everywhere, so no call site breaks. */
type CodevalancheDesktopCodexThreadIdentityClaim = {
  identity?: CodevalancheDesktopCodexThreadIdentity | null
  /**
   * Refuse a record that names no identity even when the caller names none
   * either. Off by default so a v1 store keeps serving the v1 callers that
   * wrote it; turning it on is how a fully identity-aware call site closes the
   * last unbound-to-unbound path.
   */
  requireBoundIdentity?: boolean
}

export function resolveCodevalancheDesktopCodexThreadStorePath(
  env: CodevalancheDesktopCodexThreadStoreEnv = {},
  deps: CodevalancheDesktopUserDataRootDeps = {},
): string | null {
  const explicitPath = normalizeAbsolutePath(env.CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH)
  if (explicitPath) return explicitPath
  const userDataDir = normalizeAbsolutePath(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
  if (userDataDir) return path.join(userDataDir, "codex-threads.json")
  const platformDataDir = resolveCodevalancheDesktopPlatformDataDir(env, deps)
  return path.join(platformDataDir, "codex-threads.json")
}

function resolveCodevalancheDesktopPlatformDataDir(
  env: CodevalancheDesktopCodexThreadStoreEnv,
  deps: CodevalancheDesktopUserDataRootDeps = {},
): string {
  const localAppData = normalizeAbsolutePath(env.LOCALAPPDATA)
  if (localAppData) return path.join(localAppData, "CodevalancheDesktop")
  const appData = normalizeAbsolutePath(env.APPDATA)
  if (appData) return path.join(appData, "CodevalancheDesktop")
  const home = normalizeAbsolutePath(env.HOME)
    || normalizeAbsolutePath(env.USERPROFILE)
    || (deps.homedir ?? os.homedir)()
  return resolveCodevalancheDesktopPlatformUserDataRoot({
    home,
    platform: deps.platform ?? process.platform,
    windowsHomeRoot: codevalancheDesktopWindowsDotRoot,
  })
}

/**
 * Derive the identity evidence a record may carry, or null when the caller's
 * identity is unusable.
 *
 * Null is never written as "unbound": an identity that cannot be derived is a
 * refusal, because degrading it to an unbound record would hand the thread to
 * the next caller that names nothing.
 */
export function deriveCodevalancheDesktopCodexThreadBinding(
  identity: CodevalancheDesktopCodexThreadIdentity | null | undefined,
): CodevalancheDesktopCodexThreadBinding | null {
  if (!identity || typeof identity !== "object") return null
  const account = (identity as { account?: unknown }).account
  if (!account || typeof account !== "object" || Array.isArray(account)) return null
  const rawAccount = account as Partial<CodevalancheAccountIdentity>
  const driverId = typeof rawAccount.driverId === "string"
    ? resolveCodevalanchePersistedProviderDriverId(rawAccount.driverId)
    : null
  if (!driverId) return null
  const accountRef = rawAccount.accountRef === null
    ? null
    : typeof rawAccount.accountRef === "string" ? rawAccount.accountRef : undefined
  if (accountRef === undefined) return null
  const credentialScope = typeof rawAccount.credentialScope === "string" ? rawAccount.credentialScope.trim() : ""
  if (!credentialScope) return null
  const modelId = typeof identity.modelId === "string" ? identity.modelId.trim() : ""
  if (!modelId) return null
  const codexHomeId = deriveCodexHomeId(identity.codexHome)
  if (!codexHomeId) return null

  const connectionId = identity.connectionId ?? deriveCodevalancheProviderConnection({ driverId, accountRef, credentialScope }).connectionId
  if (identity.connectionId !== undefined && !isNativeConnectionId(identity.connectionId)) return null
  return {
    connectionId,
    driverId,
    credentialFingerprint: digest32(CREDENTIAL_FINGERPRINT_DOMAIN, credentialScope),
    modelId,
    codexHomeId,
  }
}

/**
 * Read everything stored for a conversation and say whether this caller may
 * resume it. The refusal is reported rather than thrown, so a caller can start
 * a fresh thread without having to guess why.
 */
export async function lookupCodevalancheDesktopCodexThreadRecords(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  readText: (filePath: string) => Promise<string>
  workspaceId: string
  conversationId: string
} & CodevalancheDesktopCodexThreadIdentityClaim): Promise<CodevalancheDesktopCodexThreadLookup> {
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  if (typeof input.readText !== "function") throw new Error("codevalanche_desktop_codex_thread_store_reader_required")
  const claimed = requireClaimedBinding(input)
  if (!storePath) return { stored: [], resumable: null, refusal: "absent" }
  const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({
    storePath,
    readText: input.readText,
  })
  const stored = findCodevalancheDesktopCodexThreadRecords(doc, input.workspaceId, input.conversationId)
  return resolveCodevalancheDesktopCodexThreadLookup(stored, claimed, input.requireBoundIdentity === true)
}

/**
 * The opaque CODEX_HOME digests already recorded for one conversation, so the
 * executor can keep a conversation in the home that holds its native thread.
 * Reads only; returns digests, never paths or thread contents.
 */
export async function readCodevalancheDesktopCodexThreadHomeIds(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  readText: (filePath: string) => Promise<string>
  workspaceId: string
  conversationId: string
}): Promise<ReadonlySet<string>> {
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  if (!storePath) return new Set()
  const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({ storePath, readText: input.readText })
  const ids = new Set<string>()
  for (const record of findCodevalancheDesktopCodexThreadRecords(doc, input.workspaceId, input.conversationId)) {
    if (record.binding?.codexHomeId) ids.add(record.binding.codexHomeId)
  }
  return ids
}

/** The same digest the store records for a home, for comparing homes without paths. */
export function deriveCodevalancheDesktopCodexThreadHomeId(codexHome: string): string | null {
  return deriveCodexHomeId(codexHome)
}

export async function readCodevalancheDesktopCodexThreadRecord(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  readText: (filePath: string) => Promise<string>
  workspaceId: string
  conversationId: string
  /** Only a caller that revalidated the native named account may permit token refresh. */
  allowVerifiedAccountRefresh?: boolean
  /** A selected model may change within the same verified account/key and native home. */
  allowVerifiedModelSwitch?: boolean
} & CodevalancheDesktopCodexThreadIdentityClaim): Promise<CodevalancheDesktopCodexThreadRecord | null> {
  const lookup = await lookupCodevalancheDesktopCodexThreadRecords(input)
  if (lookup.resumable && !input.allowVerifiedModelSwitch) return lookup.resumable
  const allowAccountRefresh = input.allowVerifiedAccountRefresh === true && input.identity?.account.driverId === "codex" && Boolean(input.identity.account.accountRef)
  if (!allowAccountRefresh && !input.allowVerifiedModelSwitch) return null
  const claimed = deriveCodevalancheDesktopCodexThreadBinding(input.identity)
  if (!claimed) return null
  // The latest owned thread carries the task's current history, including a
  // preceding turn on another explicitly selected model. Account/home never
  // change here; API keys still require the exact credential fingerprint.
  return lookup.stored.filter((record) => record.binding
    && record.binding.driverId === claimed.driverId
    && record.binding.connectionId === claimed.connectionId
    && record.binding.codexHomeId === claimed.codexHomeId
    && (record.binding.modelId === claimed.modelId || input.allowVerifiedModelSwitch)
    && (record.binding.credentialFingerprint === claimed.credentialFingerprint || allowAccountRefresh))
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0] ?? null
}

export async function upsertCodevalancheDesktopCodexThreadRecord(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  workspaceId: string
  conversationId: string
  threadId: string
  usageCheckpoint?: CodevalancheDesktopCodexUsageCheckpoint | null
  applicationContext?: CodexApplicationContextCheckpoint | null
  now?: () => string
} & CodevalancheDesktopCodexThreadIdentityClaim
  & CodevalancheDesktopCodexThreadStoreMutationIo): Promise<CodevalancheDesktopCodexThreadRecord | null> {
  const claimed = requireClaimedBinding(input)
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  const workspaceId = normalizeStoreKey(input.workspaceId)
  const conversationId = normalizeStoreKey(input.conversationId)
  const threadId = input.threadId.trim()
  if (!storePath || !workspaceId || !conversationId || !threadId) return null
  const applicationContext = input.applicationContext ? normalizeCodexApplicationContextCheckpoint(input.applicationContext) : null
  if (input.applicationContext && !applicationContext) throw new Error("codevalanche_desktop_codex_thread_store_invalid_application_context")

  return withCodevalancheDesktopCodexThreadStoreMutation(async () => {
    const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({
      storePath,
      readText: input.readText,
    })
    if (doc.unreadable) await quarantineUnreadableFile(storePath, { rename: input.renameFile || rename, signal: input.signal })
    const siblings = findCodevalancheDesktopCodexThreadRecords(doc, workspaceId, conversationId)
    // A caller that names no identity may still keep the evidence a record
    // already carries for the very same thread id. Preserving what is stored is
    // the opposite of fabricating what is missing.
    const binding = claimed ?? adoptCodevalancheDesktopCodexThreadBinding(siblings, threadId)
    const bindingKey = readCodevalancheDesktopCodexThreadBindingKey(binding)
    const existing = siblings.find((record) =>
      readCodevalancheDesktopCodexThreadBindingKey(record.binding) === bindingKey) || null
    const requestedUsageCheckpoint = input.usageCheckpoint === null
      ? undefined
      : input.usageCheckpoint === undefined
        ? existing?.threadId === threadId
          ? existing.usageCheckpoint
          : undefined
        : normalizeCodevalancheDesktopCodexUsageCheckpoint(input.usageCheckpoint)
    if (input.usageCheckpoint !== undefined && input.usageCheckpoint !== null && !requestedUsageCheckpoint) {
      throw new Error("codevalanche_desktop_codex_thread_store_invalid_usage_checkpoint")
    }
    const nextRecord: CodevalancheDesktopCodexThreadRecord = {
      workspaceId,
      conversationId,
      binding,
      threadId,
      ...(requestedUsageCheckpoint ? { usageCheckpoint: requestedUsageCheckpoint } : {}),
      ...(input.applicationContext === null ? {} : applicationContext
        ? { applicationContext }
        : existing?.threadId === threadId && existing.applicationContext ? { applicationContext: existing.applicationContext } : {}),
      updatedAt: input.now?.() || new Date().toISOString(),
    }
    await writeCodevalancheDesktopCodexThreadStoreDocument({
      ...input,
      storePath,
      records: replaceCodevalancheDesktopCodexThreadRecord(doc, nextRecord),
    })
    return nextRecord
  })
}

/** Delivery updates require the exact still-owned mapping. Compaction clears
 * every resumable claim for its native history, without deleting any mapping.
 */
export async function updateCodevalancheDesktopCodexThreadApplicationContext(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv; workspaceId: string; conversationId: string; threadId: string
  identity: CodevalancheDesktopCodexThreadIdentity; applicationContext: CodexApplicationContextCheckpoint | null
  /** Only the adapter that revalidated a named native account may permit refresh. */
  allowVerifiedAccountRefresh?: boolean
} & CodevalancheDesktopCodexThreadStoreMutationIo): Promise<boolean> {
  const claimed = requireClaimedBinding(input)
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  const applicationContext = input.applicationContext ? normalizeCodexApplicationContextCheckpoint(input.applicationContext) : null
  if (input.applicationContext && !applicationContext) throw new Error("codevalanche_desktop_codex_thread_store_invalid_application_context")
  if (!storePath || !claimed) return false
  return withCodevalancheDesktopCodexThreadStoreMutation(async () => {
    const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({ storePath, readText: input.readText })
    const stored = findCodevalancheDesktopCodexThreadRecords(doc, input.workspaceId, input.conversationId)
    const existing = resolveCodevalancheDesktopCodexThreadLookup(stored, claimed, true).resumable
    if (!existing || existing.threadId !== input.threadId || doc.unreadable) return false
    const { applicationContext: _previous, ...record } = existing
    const next = { ...record, ...(applicationContext ? { applicationContext } : {}) }
    const allowAccountRefresh = input.allowVerifiedAccountRefresh === true && input.identity.account.driverId === "codex" && Boolean(input.identity.account.accountRef)
    const records = applicationContext ? replaceCodevalancheDesktopCodexThreadRecord(doc, next) : doc.records.map(candidate => {
      const binding = candidate.binding
      if (candidate.threadId !== input.threadId || !binding || binding.driverId !== claimed.driverId
        || binding.connectionId !== claimed.connectionId || binding.codexHomeId !== claimed.codexHomeId
        || (binding.credentialFingerprint !== claimed.credentialFingerprint && !allowAccountRefresh)) return candidate
      const { applicationContext: _delivery, ...retained } = candidate
      return retained
    })
    await writeCodevalancheDesktopCodexThreadStoreDocument({ ...input, storePath, records })
    return true
  })
}

/**
 * Re-persist a record exactly as it was read, identity included.
 *
 * The app-server checks a mapping out before its turn and puts it back when
 * `turn/start` is authoritatively rejected. Rebuilding that write out of loose
 * fields would drop the binding and orphan the thread, so restore takes the
 * record itself.
 */
export async function restoreCodevalancheDesktopCodexThreadRecord(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  record: CodevalancheDesktopCodexThreadRecord
} & CodevalancheDesktopCodexThreadStoreMutationIo): Promise<boolean> {
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  const record = normalizeCodevalancheDesktopCodexThreadRecord(input.record, { allowBinding: true })
  if (!storePath || !record) return false
  return withCodevalancheDesktopCodexThreadStoreMutation(async () => {
    const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({
      storePath,
      readText: input.readText,
    })
    if (doc.unreadable) await quarantineUnreadableFile(storePath, { rename: input.renameFile || rename, signal: input.signal })
    await writeCodevalancheDesktopCodexThreadStoreDocument({
      ...input,
      storePath,
      records: replaceCodevalancheDesktopCodexThreadRecord(doc, record),
    })
    return true
  })
}

export async function deleteCodevalancheDesktopCodexThreadRecord(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  workspaceId: string
  conversationId: string
} & CodevalancheDesktopCodexThreadIdentityClaim
  & CodevalancheDesktopCodexThreadStoreMutationIo): Promise<boolean> {
  const claimed = requireClaimedBinding(input)
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  const workspaceId = normalizeStoreKey(input.workspaceId)
  const conversationId = normalizeStoreKey(input.conversationId)
  if (!storePath || !workspaceId || !conversationId) return false
  const claimedKey = input.identity ? readCodevalancheDesktopCodexThreadBindingKey(claimed) : null
  return withCodevalancheDesktopCodexThreadStoreMutation(async () => {
    const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({
      storePath,
      readText: input.readText,
    })
    if (doc.unreadable) await quarantineUnreadableFile(storePath, { rename: input.renameFile || rename, signal: input.signal })
    // A caller that names an identity deletes exactly its own record; one that
    // names none cannot tell the identities apart, so it forgets the whole
    // conversation rather than guessing which record was its own.
    const records = doc.records.filter((record) =>
      !sameCodevalancheDesktopCodexThreadConversation(record, workspaceId, conversationId)
      || (claimedKey !== null && readCodevalancheDesktopCodexThreadBindingKey(record.binding) !== claimedKey))
    if (records.length === doc.records.length) return false
    await writeCodevalancheDesktopCodexThreadStoreDocument({
      ...input,
      storePath,
      records,
    })
    return true
  })
}

export async function checkoutCodevalancheDesktopCodexThreadRecord(input: {
  env?: CodevalancheDesktopCodexThreadStoreEnv
  workspaceId: string
  conversationId: string
  threadId: string
} & CodevalancheDesktopCodexThreadIdentityClaim
  & CodevalancheDesktopCodexThreadStoreMutationIo): Promise<boolean> {
  const claimed = requireClaimedBinding(input)
  const storePath = resolveCodevalancheDesktopCodexThreadStorePath(input.env)
  const workspaceId = normalizeStoreKey(input.workspaceId)
  const conversationId = normalizeStoreKey(input.conversationId)
  const threadId = input.threadId.trim()
  if (!storePath || !workspaceId || !conversationId || !threadId) return false

  return withCodevalancheDesktopCodexThreadStoreMutation(async () => {
    const doc = await loadCodevalancheDesktopCodexThreadStoreDocument({
      storePath,
      readText: input.readText,
    })
    if (doc.unreadable) await quarantineUnreadableFile(storePath, { rename: input.renameFile || rename, signal: input.signal })
    const stored = findCodevalancheDesktopCodexThreadRecords(doc, workspaceId, conversationId)
    // Checkout is a claim on one record, so it answers to the same key as read:
    // an identity that could not resume the record cannot retire it either.
    const existing = resolveCodevalancheDesktopCodexThreadLookup(
      stored,
      claimed,
      input.requireBoundIdentity === true,
    ).resumable
    if (!existing || existing.threadId !== threadId) return false
    const existingKey = readCodevalancheDesktopCodexThreadBindingKey(existing.binding)
    const records = doc.records.filter((record) =>
      !sameCodevalancheDesktopCodexThreadConversation(record, workspaceId, conversationId)
      || readCodevalancheDesktopCodexThreadBindingKey(record.binding) !== existingKey)
    await writeCodevalancheDesktopCodexThreadStoreDocument({
      ...input,
      storePath,
      records,
    })
    return true
  })
}

async function withCodevalancheDesktopCodexThreadStoreMutation<T>(mutation: () => Promise<T>): Promise<T> {
  const previous = storeMutationTail
  let release!: () => void
  storeMutationTail = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    return await mutation()
  } finally {
    release()
  }
}

async function writeCodevalancheDesktopCodexThreadStoreDocument(input: {
  storePath: string
  records: readonly CodevalancheDesktopCodexThreadRecord[]
} & CodevalancheDesktopCodexThreadStoreMutationIo): Promise<void> {
  const directory = path.dirname(input.storePath)
  await input.ensureDir?.(directory)
  const text = `${JSON.stringify({
    format: CODEX_THREAD_STORE_FORMAT,
    records: input.records.map(serializeCodevalancheDesktopCodexThreadRecord),
  }, null, 2)}\n`
  // Live #80: born in the profile's owner-only `.tmp-private` when there is
  // one, so the rename carries owner-only into the store; ENOENT/EXDEV there
  // fall back to the temp beside the store.
  const staged = stagedTempPath(input.storePath, privateStagingDirectoryFor(input.storePath))
  if (staged) {
    try { return await publishCodexThreadStoreText(input, staged, text) } catch (error) {
      if (!isStagingFallbackError(error)) throw error
    }
  }
  await publishCodexThreadStoreText(input, path.join(directory, `.${path.basename(input.storePath)}.${randomUUID()}.tmp`), text)
}

async function publishCodexThreadStoreText(
  input: { storePath: string } & CodevalancheDesktopCodexThreadStoreMutationIo,
  tempPath: string,
  text: string,
): Promise<void> {
  let renameInvoked = false
  try {
    await input.writeText(tempPath, text)
    throwIfAborted(input.signal)
    renameInvoked = true
    await renameWithTransientRetry(tempPath, input.storePath, { rename: input.renameFile || rename, signal: input.signal })
    if (!input.renameFile) await syncFileDirectory(input.storePath)
  } catch (error) {
    try { await (input.removeFile || unlink)(tempPath) } catch { /* best-effort temp cleanup */ }
    if (!renameInvoked) throwIfAborted(input.signal)
    throw error
  }
}

async function loadCodevalancheDesktopCodexThreadStoreDocument(input: {
  storePath: string
  readText: (filePath: string) => Promise<string>
}): Promise<CodevalancheDesktopCodexThreadStoreDocument> {
  try {
    return parseCodevalancheDesktopCodexThreadStoreDocument(await input.readText(input.storePath))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
    return createEmptyCodevalancheDesktopCodexThreadStoreDocument()
  }
}

function parseCodevalancheDesktopCodexThreadStoreDocument(text: string): CodevalancheDesktopCodexThreadStoreDocument {
  let parsed: { format?: unknown, records?: unknown } | null = null
  try {
    parsed = JSON.parse(text) as { format?: unknown, records?: unknown } | null
  } catch {
    return { ...createEmptyCodevalancheDesktopCodexThreadStoreDocument(), unreadable: true }
  }
  const format = parsed?.format
  // Pre-rename installs (before 2026-08-27) wrote `creator.desktop.*`; the same
  // documents, older name. Refusing them failed every Codex run on an upgraded
  // install with `codex_thread_store_invalid_format`.
  const legacy = format === CODEX_THREAD_STORE_FORMAT_LEGACY || format === "creator.desktop.codex_threads.v1"
  const current = format === CODEX_THREAD_STORE_FORMAT || format === "creator.desktop.codex_threads.v2"
  if (!parsed || (!current && !legacy) || !Array.isArray(parsed.records)) {
    throw new Error("codevalanche_desktop_codex_thread_store_invalid_format")
  }
  // A v1 document predates identity, so a v1 record carrying a binding is a
  // forged downgrade rather than an upgrade, and is refused as corrupt.
  const records = parsed.records.map((record) =>
    normalizeCodevalancheDesktopCodexThreadRecord(record, { allowBinding: !legacy }))
  if (records.some((record) => record === null)) {
    throw new Error("codevalanche_desktop_codex_thread_store_invalid_format")
  }
  return { format: CODEX_THREAD_STORE_FORMAT, records: records as CodevalancheDesktopCodexThreadRecord[] }
}

function findCodevalancheDesktopCodexThreadRecords(
  doc: CodevalancheDesktopCodexThreadStoreDocument,
  workspaceId: string,
  conversationId: string,
): readonly CodevalancheDesktopCodexThreadRecord[] {
  const normalizedWorkspaceId = normalizeStoreKey(workspaceId)
  const normalizedConversationId = normalizeStoreKey(conversationId)
  if (!normalizedWorkspaceId || !normalizedConversationId) return []
  return doc.records.filter((record) =>
    sameCodevalancheDesktopCodexThreadConversation(record, normalizedWorkspaceId, normalizedConversationId))
}

function resolveCodevalancheDesktopCodexThreadLookup(
  stored: readonly CodevalancheDesktopCodexThreadRecord[],
  claimed: CodevalancheDesktopCodexThreadBinding | null,
  requireBoundIdentity: boolean,
): CodevalancheDesktopCodexThreadLookup {
  if (stored.length === 0) return { stored, resumable: null, refusal: "absent" }
  const claimedKey = readCodevalancheDesktopCodexThreadBindingKey(claimed)
  const match = stored.find((record) =>
    readCodevalancheDesktopCodexThreadBindingKey(record.binding) === claimedKey) || null
  if (match && !(requireBoundIdentity && match.binding === null)) {
    return { stored, resumable: match, refusal: null }
  }
  if (match) return { stored, resumable: null, refusal: "unbound_record" }
  if (!claimed) {
    return { stored, resumable: null, refusal: "unclaimed_identity" }
  }
  return {
    stored,
    resumable: null,
    refusal: stored.every((record) => record.binding === null) ? "unbound_record" : "identity_mismatch",
  }
}

/**
 * Replace the record that shares this one's key, and clear whatever the new
 * record supersedes.
 *
 * A record that names an identity only displaces its own key, plus the unbound
 * legacy record it replaces — other accounts keep their own threads. A record
 * that names none cannot tell those accounts apart, so it takes the whole
 * conversation with it rather than leaving a stale claim resumable.
 */
function replaceCodevalancheDesktopCodexThreadRecord(
  doc: CodevalancheDesktopCodexThreadStoreDocument,
  next: CodevalancheDesktopCodexThreadRecord,
): readonly CodevalancheDesktopCodexThreadRecord[] {
  const nextKey = readCodevalancheDesktopCodexThreadBindingKey(next.binding)
  return [
    next,
    ...doc.records.filter((record) => {
      if (!sameCodevalancheDesktopCodexThreadConversation(record, next.workspaceId, next.conversationId)) return true
      if (!next.binding) return false
      const recordKey = readCodevalancheDesktopCodexThreadBindingKey(record.binding)
      return recordKey !== nextKey && recordKey !== UNBOUND_BINDING_KEY
    }),
  ]
}

/**
 * The binding a caller that named none may still keep: the one already stored
 * for this exact thread id, and only when a single record claims it.
 */
function adoptCodevalancheDesktopCodexThreadBinding(
  siblings: readonly CodevalancheDesktopCodexThreadRecord[],
  threadId: string,
): CodevalancheDesktopCodexThreadBinding | null {
  const candidates = siblings.filter((record) => record.threadId === threadId)
  return candidates.length === 1 ? candidates[0]!.binding : null
}

function sameCodevalancheDesktopCodexThreadConversation(
  record: CodevalancheDesktopCodexThreadRecord,
  workspaceId: string,
  conversationId: string,
): boolean {
  return record.workspaceId === workspaceId && record.conversationId === conversationId
}

function readCodevalancheDesktopCodexThreadBindingKey(
  binding: CodevalancheDesktopCodexThreadBinding | null,
): string {
  if (!binding) return UNBOUND_BINDING_KEY
  return [
    "bound",
    binding.connectionId,
    binding.driverId,
    binding.credentialFingerprint,
    binding.codexHomeId,
    binding.modelId,
  ].join("\u0000")
}

/**
 * Derive the caller's binding, refusing loudly when it named an identity that
 * cannot be derived. `undefined`/`null` means "named none", which is a claim of
 * its own and never an error.
 */
function requireClaimedBinding(
  input: CodevalancheDesktopCodexThreadIdentityClaim,
): CodevalancheDesktopCodexThreadBinding | null {
  if (input.identity === undefined || input.identity === null) return null
  const binding = deriveCodevalancheDesktopCodexThreadBinding(input.identity)
  if (!binding) throw new Error("codevalanche_desktop_codex_thread_store_invalid_identity")
  return binding
}

function serializeCodevalancheDesktopCodexThreadRecord(record: CodevalancheDesktopCodexThreadRecord): unknown {
  return {
    workspaceId: record.workspaceId,
    conversationId: record.conversationId,
    binding: record.binding
      ? {
          connectionId: record.binding.connectionId,
          driverId: record.binding.driverId,
          credentialFingerprint: record.binding.credentialFingerprint,
          modelId: record.binding.modelId,
          codexHomeId: record.binding.codexHomeId,
        }
      : null,
    threadId: record.threadId,
    ...(record.usageCheckpoint ? { usageCheckpoint: record.usageCheckpoint } : {}),
    ...(record.applicationContext ? { applicationContext: record.applicationContext } : {}),
    updatedAt: record.updatedAt,
  }
}

function normalizeCodevalancheDesktopCodexThreadRecord(
  value: unknown,
  options: { allowBinding: boolean },
): CodevalancheDesktopCodexThreadRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Partial<CodevalancheDesktopCodexThreadRecord>
  const workspaceId = normalizeStoreKey(raw.workspaceId)
  const conversationId = normalizeStoreKey(raw.conversationId)
  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : ""
  if (!workspaceId || !conversationId || !threadId) return null
  const hasBinding = Object.prototype.hasOwnProperty.call(raw, "binding")
  if (hasBinding && !options.allowBinding && raw.binding !== null) return null
  let binding: CodevalancheDesktopCodexThreadBinding | null = null
  if (hasBinding && raw.binding !== null && raw.binding !== undefined) {
    binding = normalizeCodevalancheDesktopCodexThreadBinding(raw.binding)
    if (!binding) return null
  }
  const hasUsageCheckpoint = Object.prototype.hasOwnProperty.call(raw, "usageCheckpoint")
  const usageCheckpoint = hasUsageCheckpoint
    ? normalizeCodevalancheDesktopCodexUsageCheckpoint(raw.usageCheckpoint)
    : undefined
  if (hasUsageCheckpoint && !usageCheckpoint) return null
  const applicationContext = normalizeCodexApplicationContextCheckpoint(raw.applicationContext)
  if (raw.applicationContext !== undefined && !applicationContext) return null
  const hasUpdatedAt = Object.prototype.hasOwnProperty.call(raw, "updatedAt")
  const updatedAt = hasUpdatedAt && typeof raw.updatedAt === "string" ? raw.updatedAt.trim() : ""
  const updatedAtTime = Date.parse(updatedAt)
  if (hasUpdatedAt && (!updatedAt || !Number.isFinite(updatedAtTime) || new Date(updatedAtTime).toISOString() !== updatedAt)) return null
  return {
    workspaceId,
    conversationId,
    binding,
    threadId,
    ...(usageCheckpoint ? { usageCheckpoint } : {}),
    ...(applicationContext ? { applicationContext } : {}),
    updatedAt: hasUpdatedAt ? updatedAt : new Date(0).toISOString(),
  }
}

/**
 * A stored binding is only evidence while every component still reads as one.
 * A partly corrupt binding is refused as an invalid document rather than
 * softened into "unbound", which would be a downgrade path into resumption.
 */
function normalizeCodevalancheDesktopCodexThreadBinding(
  value: unknown,
): CodevalancheDesktopCodexThreadBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Partial<CodevalancheDesktopCodexThreadBinding>
  const driverId = typeof raw.driverId === "string" ? resolveCodevalanchePersistedProviderDriverId(raw.driverId) : null
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : ""
  if (
    !driverId
    || !modelId
    || !(isOpaqueDigest(raw.connectionId) || isNativeConnectionId(raw.connectionId))
    || !isOpaqueDigest(raw.credentialFingerprint)
    || !isOpaqueDigest(raw.codexHomeId)
  ) {
    return null
  }
  return {
    connectionId: raw.connectionId,
    driverId,
    credentialFingerprint: raw.credentialFingerprint,
    modelId,
    codexHomeId: raw.codexHomeId,
  }
}

function isNativeConnectionId(value: unknown): value is string {
  return typeof value === "string" && /^cvconn_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
}

const CODEX_USAGE_CHECKPOINT_ACCEPTED_FORMATS = new Set([
  "codevalanche.codex_cli.usage_checkpoint.v1",
  "codevalanche.codex_sdk.usage_checkpoint.v1",
  "creator.codex_cli.usage_checkpoint.v1",
  "creator.codex_sdk.usage_checkpoint.v1",
])

function normalizeCodevalancheDesktopCodexUsageCheckpoint(
  value: unknown,
): CodevalancheDesktopCodexUsageCheckpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Partial<CodevalancheDesktopCodexUsageCheckpoint>
  // Pre-rename installs wrote the checkpoint under its old names (the store
  // document itself was already accepted under `creator.desktop.*`, but every
  // record inside it still failed here, which failed the WHOLE store and every
  // Codex run on an upgraded install with `codex_thread_store_invalid_format`;
  // measured on the reference profile 2026-09-02, 30 records). Same numbers,
  // older label: brought forward to the current name.
  if (
    !CODEX_USAGE_CHECKPOINT_ACCEPTED_FORMATS.has(raw.format as string)
    || !isNonNegativeSafeInteger(raw.input_tokens)
    || !isNonNegativeSafeInteger(raw.cached_input_tokens)
    || (
      raw.cache_write_input_tokens !== undefined
      && !isNonNegativeSafeInteger(raw.cache_write_input_tokens)
    )
    || !isNonNegativeSafeInteger(raw.output_tokens)
    || !isNonNegativeSafeInteger(raw.reasoning_output_tokens)
    || raw.cached_input_tokens > raw.input_tokens
    || raw.reasoning_output_tokens > raw.output_tokens
  ) {
    return null
  }
  return {
    format: "codevalanche.codex_cli.usage_checkpoint.v1",
    input_tokens: raw.input_tokens,
    cached_input_tokens: raw.cached_input_tokens,
    ...(raw.cache_write_input_tokens === undefined
      ? {}
      : { cache_write_input_tokens: raw.cache_write_input_tokens }),
    output_tokens: raw.output_tokens,
    reasoning_output_tokens: raw.reasoning_output_tokens,
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isOpaqueDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value)
}

/**
 * Identify a CODEX_HOME without persisting where it is: the directory holds the
 * auth file, so its path is secret-adjacent and a digest is the whole point.
 * Normalization matches how the app-server compares its two candidate homes.
 */
function deriveCodexHomeId(codexHome: unknown): string | null {
  if (typeof codexHome !== "string") return null
  const trimmed = codexHome.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) return null
  const resolved = path.resolve(trimmed).replace(/\\/g, "/")
  return digest32(CODEX_HOME_ID_DOMAIN, process.platform === "win32" ? resolved.toLowerCase() : resolved)
}

function digest32(domain: string, value: string): string {
  return createHash("sha256").update(domain).update("\u0000").update(value).digest("hex").slice(0, 32)
}

function createEmptyCodevalancheDesktopCodexThreadStoreDocument(): CodevalancheDesktopCodexThreadStoreDocument {
  return {
    format: CODEX_THREAD_STORE_FORMAT,
    records: [],
  }
}

function normalizeStoreKey(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function normalizeAbsolutePath(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) return null
  return path.resolve(trimmed)
}

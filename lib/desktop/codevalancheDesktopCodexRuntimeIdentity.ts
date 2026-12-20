import { createHash, randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, type BigIntStats } from "node:fs"
import path from "node:path"

import type { CodevalancheAgentExternalAgentCodexContextWindow } from "../agent/codevalancheAgentExternalAgentRun.ts"
import type { CodevalancheAccountIdentity } from "../ai/codevalancheProviderContracts.ts"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { deriveCodevalancheProviderConnection } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { isCodevalancheProviderDriverId, type CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import {
  fingerprintCodevalancheDesktopCodexCliSourceAuthority,
  type CodevalancheDesktopCodexCliSourceAuthSeal,
} from "./codevalancheDesktopCodexCliCredentialIdentity.ts"
import {
  codevalancheDesktopCodexCliDirectoryIdentity as directoryIdentity,
  codevalancheDesktopCodexCliFileIdentity as fileIdentity,
  codevalancheDesktopCodexCliSamePath as samePath,
} from "./codevalancheDesktopCodexCliIsolationSeal.ts"
import { inspectCodevalancheDesktopCodexCliManagedAuth } from "./codevalancheDesktopCodexCliSanitizedAuth.ts"
import type { CodevalancheDesktopCodexThreadIdentity } from "./chat/codevalancheDesktopCodexThreadStore.ts"
import { resolveCodevalancheCodexApiKeyHomeBinding } from "./codexCliApiKeyHome.ts"
import { resolveCodevalancheCodexLocalHomeBinding, type CodevalancheCodexLocalHomeContinuity } from "./local-models/codexCliLocalEngineHome.ts"

/**
 * The one Codevalanche-owned producer of a Codex run's account identity.
 *
 * Everything it reads it reads itself, from the filesystem: the auth file of
 * the exact CODEX_HOME the run will use, validated with the same safety checks
 * as the sealed Codex CLI reader and cross-checked against both JWTs by the
 * shared managed-auth inspector. Nothing about the executing client is an
 * input, so the party that wants to run can never be the party that says who
 * it is. Token bytes stay inside this module; what leaves is the account id,
 * an opaque rotation scope, and a seal made of digests.
 */

const MAX_AUTH_JSON_BYTES = 1024 * 1024

export type CodevalancheDesktopCodexRuntimeIdentityRefusal =
  /** No auth file exists at this home. */
  | "auth_absent"
  /** The file exists and is not a safe, valid subscription credential. */
  | "auth_invalid"
  /** Real material for a route this identity cannot represent (api key). */
  | "auth_unsupported"
  /** A subscription credential whose access token has expired. */
  | "reconnect_required"

export class CodevalancheDesktopCodexRuntimeIdentityError extends Error {
  readonly code: CodevalancheDesktopCodexRuntimeIdentityRefusal
  constructor(code: CodevalancheDesktopCodexRuntimeIdentityRefusal) {
    super(`codex_runtime_identity_${code}`)
    this.name = "CodevalancheDesktopCodexRuntimeIdentityError"
    this.code = code
  }
}

export type CodevalancheDesktopCodexRuntimeIdentity = {
  /** The claim the thread store consumes. Ratified by this module. */
  readonly identity: CodevalancheDesktopCodexThreadIdentity
  /**
   * The source-auth seal at derivation time, for the during-run monitor: it
   * goes stale the moment the credential file rotates, moves or changes shape,
   * via `isCodevalancheDesktopCodexCliSourceAuthSealCurrent`.
   */
  readonly seal: CodevalancheDesktopCodexCliSourceAuthSeal
  /**
   * The ChatGPT plan tier the credential names (`chatgpt_plan_type`). The
   * managed-auth inspector has always parsed it; nothing carried it out, so
   * no surface could tell a Plus account from a Pro one. Null when the
   * credential does not name a tier - never guessed from anything else.
   */
  readonly planTier: string | null
}

/**
 * Only identity objects this module created are honored by the store closures.
 * A provider that constructs the same shape by hand fails the membership test,
 * which is what turns "the client does not supply its own identity" from a
 * convention into a property.
 */
const RATIFIED_IDENTITIES = new WeakSet<CodevalancheDesktopCodexThreadIdentity>()

export function isCodevalancheDesktopCodexRuntimeIdentityRatified(
  identity: CodevalancheDesktopCodexThreadIdentity,
): boolean {
  return RATIFIED_IDENTITIES.has(identity)
}

/** The selected server-owned API key, with a separate durable native home. */
export function deriveCodevalancheDesktopCodexApiKeyRuntimeIdentity(input: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly modelId: string
  readonly platform: NodeJS.Platform
}): Pick<CodevalancheDesktopCodexRuntimeIdentity, "identity"> {
  const binding = resolveCodevalancheCodexApiKeyHomeBinding(input.env)
  const stats = lstatSync(/* turbopackIgnore: true */ binding.home)
  if (!stats.isDirectory() || stats.isSymbolicLink()
    || !samePath(realpathSync(/* turbopackIgnore: true */ binding.home), binding.home, input.platform)
    || !input.modelId.trim()) throw refusal("auth_invalid")
  const identity: CodevalancheDesktopCodexThreadIdentity = Object.freeze({
    account: Object.freeze({ driverId: "openai", accountRef: null, credentialScope: binding.credentialScope }),
    modelId: input.modelId,
    codexHome: binding.home,
    ...(binding.connectionId ? { connectionId: binding.connectionId } : {}),
  })
  RATIFIED_IDENTITIES.add(identity)
  return { identity }
}

/** Local session identity follows the trusted task and engine, not its rotating grant. */
export function deriveCodevalancheDesktopCodexLocalRuntimeIdentity(input: {
  readonly baseUrl: string
  readonly modelTag: string
  readonly continuity: CodevalancheCodexLocalHomeContinuity
  readonly platform: NodeJS.Platform
}): Pick<CodevalancheDesktopCodexRuntimeIdentity, "identity"> {
  const binding = resolveCodevalancheCodexLocalHomeBinding(input)
  const stats = lstatSync(/* turbopackIgnore: true */ binding.home)
  if (!stats.isDirectory() || stats.isSymbolicLink() || !samePath(realpathSync(/* turbopackIgnore: true */ binding.home), binding.home, input.platform)) throw refusal("auth_invalid")
  const identity: CodevalancheDesktopCodexThreadIdentity = Object.freeze({
    // The continuity driver is free-form (an external local server, or a BYOK
    // vendor gateway), so it is admitted only when it is a REGISTERED driver
    // id; anything else falls back to the Codevalanche-served default rather
    // than minting an identity around a name no registry knows.
    account: Object.freeze({
      driverId: isCodevalancheProviderDriverId(input.continuity.driverId ?? "")
        ? input.continuity.driverId as CodevalancheProviderDriverId
        : "creator-local",
      accountRef: null,
      credentialScope: binding.credentialScope,
    }),
    modelId: input.modelTag,
    codexHome: binding.home,
    ...(input.continuity.connectionId ? { connectionId: input.continuity.connectionId } : {}),
  })
  RATIFIED_IDENTITIES.add(identity)
  return { identity }
}

export function deriveCodevalancheDesktopCodexRuntimeIdentity(input: {
  readonly codexHome: string
  readonly modelId: string
  readonly platform: NodeJS.Platform
  readonly nowMs?: number
}): CodevalancheDesktopCodexRuntimeIdentity {
  const codexHome = path.resolve(/* turbopackIgnore: true */ input.codexHome)
  let homeStats: BigIntStats
  try {
    homeStats = lstatSync(/* turbopackIgnore: true */ codexHome, { bigint: true })
  } catch (error) {
    throw refusal(isNodeErrorCode(error, "ENOENT") ? "auth_absent" : "auth_invalid")
  }
  let resolvedHome: string
  try {
    resolvedHome = realpathSync(/* turbopackIgnore: true */ codexHome)
  } catch {
    throw refusal("auth_invalid")
  }
  if (
    homeStats.isSymbolicLink()
    || !homeStats.isDirectory()
    || !samePath(codexHome, resolvedHome, input.platform)
  ) throw refusal("auth_invalid")

  const authFile = path.join(/* turbopackIgnore: true */ codexHome, "auth.json")
  let authStats: BigIntStats
  try {
    authStats = lstatSync(/* turbopackIgnore: true */ authFile, { bigint: true })
  } catch (error) {
    throw refusal(isNodeErrorCode(error, "ENOENT") ? "auth_absent" : "auth_invalid")
  }
  let resolvedAuth: string
  try {
    resolvedAuth = realpathSync(/* turbopackIgnore: true */ authFile)
  } catch {
    throw refusal("auth_invalid")
  }
  if (
    authStats.isSymbolicLink()
    || !authStats.isFile()
    || authStats.nlink !== BigInt(1)
    || authStats.size <= BigInt(0)
    || authStats.size > BigInt(MAX_AUTH_JSON_BYTES)
    || !samePath(authFile, resolvedAuth, input.platform)
    || !hasSafeAuthPermissions(authStats, input.platform)
  ) throw refusal("auth_invalid")

  let bytes: Buffer
  try {
    bytes = readFileSync(/* turbopackIgnore: true */ authFile)
  } catch {
    throw refusal("auth_invalid")
  }
  const inspected = inspectCodevalancheDesktopCodexCliManagedAuth(bytes, input.nowMs)
  if (inspected.state === "unsupported") throw refusal("auth_unsupported")
  if (inspected.state === "reconnect_required") throw refusal("reconnect_required")
  if (inspected.state !== "ready") throw refusal("auth_invalid")

  const seal: CodevalancheDesktopCodexCliSourceAuthSeal = {
    accountId: inspected.accountId,
    authFile,
    codexHome,
    codexHomeIdentity: directoryIdentity(homeStats),
    identity: fileIdentity(authStats),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  }

  const account: CodevalancheAccountIdentity = {
    driverId: "codex",
    accountRef: inspected.accountId,
    // The rotation scope, not the credential: the authority fingerprint moves
    // whenever the account, the file bytes, the inode or the home change.
    credentialScope: fingerprintCodevalancheDesktopCodexCliSourceAuthority(seal),
  }
  const identity: CodevalancheDesktopCodexThreadIdentity = {
    account,
    modelId: input.modelId,
    codexHome,
  }
  // Ratification is by reference, so the reference must not be mutable: a
  // frozen identity cannot keep its membership while changing the binding it
  // derives to at the store door.
  Object.freeze(account)
  Object.freeze(identity)
  RATIFIED_IDENTITIES.add(identity)
  return { identity, seal, planTier: inspected.planType }
}

/**
 * Post-apply persistence proof.
 *
 * The diff-decision request arrives later and only carries JSON, and JSON is
 * not evidence. The provider that verified an identity registers what may be
 * persisted; what travels through the run output is a random handle. Consuming
 * returns exactly what was issued, once — a tampered or unknown handle returns
 * nothing, and after a process restart the registry is empty, so persistence
 * is skipped and continuity degrades to a fresh thread instead of an unbound
 * record.
 */
type CodevalancheDesktopCodexThreadPersistClaim = {
  readonly identity: CodevalancheDesktopCodexThreadIdentity
  readonly workspaceId: string
  readonly conversationId: string
  readonly threadId: string
}

export type CodevalancheDesktopCodexContextWindowAttestationBinding = {
  readonly runId: string
  readonly toolCallId: string
  readonly capabilityId: "external_agent.run"
  readonly providerId: "external-agent"
  readonly contextWindow: CodevalancheAgentExternalAgentCodexContextWindow
}

const PERSIST_PROOFS = new Map<string, CodevalancheDesktopCodexThreadPersistClaim & {
  readonly expiresAtMs: number
  readonly contextWindowAttestation: CodevalancheDesktopCodexContextWindowAttestationBinding | null
  persistenceConsumed: boolean
}>()
const PERSIST_PROOF_TTL_MS = 24 * 60 * 60_000
const PERSIST_PROOF_MAX_ENTRIES = 256

export function issueCodevalancheDesktopCodexThreadPersistProof(
  input: CodevalancheDesktopCodexThreadPersistClaim & {
    readonly contextWindowAttestation?: CodevalancheDesktopCodexContextWindowAttestationBinding | null
    readonly nowMs?: () => number
  },
): string {
  // Only a producer-derived identity may mint a persistable claim. Without
  // this, any future issuer with a hand-built identity would register one
  // silently, and the post-apply consumer would trust it.
  if (!RATIFIED_IDENTITIES.has(input.identity)) {
    throw new Error("codex_thread_persist_proof_identity_unratified")
  }
  const contextWindowAttestation = input.contextWindowAttestation
    ? validateContextWindowAttestation(input, input.contextWindowAttestation)
    : null
  const now = input.nowMs?.() ?? Date.now()
  for (const [token, entry] of PERSIST_PROOFS) {
    if (entry.expiresAtMs <= now) PERSIST_PROOFS.delete(token)
  }
  while (PERSIST_PROOFS.size >= PERSIST_PROOF_MAX_ENTRIES) {
    const oldest = PERSIST_PROOFS.keys().next().value
    if (oldest === undefined) break
    PERSIST_PROOFS.delete(oldest)
  }
  const token = `codexpersist_${randomUUID()}`
  PERSIST_PROOFS.set(token, {
    identity: input.identity,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    threadId: input.threadId,
    contextWindowAttestation,
    persistenceConsumed: false,
    expiresAtMs: now + PERSIST_PROOF_TTL_MS,
  })
  return token
}

export function consumeCodevalancheDesktopCodexThreadPersistProof(
  token: string,
  nowMs?: () => number,
): CodevalancheDesktopCodexThreadPersistClaim | null {
  const entry = PERSIST_PROOFS.get(token)
  if (!entry) return null
  if (entry.expiresAtMs <= (nowMs?.() ?? Date.now())) {
    PERSIST_PROOFS.delete(token)
    return null
  }
  if (entry.persistenceConsumed) return null
  entry.persistenceConsumed = true
  return {
    identity: entry.identity,
    workspaceId: entry.workspaceId,
    conversationId: entry.conversationId,
    threadId: entry.threadId,
  }
}

/**
 * Reusable read attestation over the same opaque handle whose mutation grant is
 * single-use. Studio polls the same run repeatedly, so reads verify without
 * consuming; thread-store persistence still consumes exactly once.
 */
export function verifyCodevalancheDesktopCodexThreadPersistProof(
  token: string,
  expected: CodevalancheDesktopCodexContextWindowAttestationBinding,
  nowMs?: () => number,
): boolean {
  const entry = PERSIST_PROOFS.get(token)
  if (!entry) return false
  if (entry.expiresAtMs <= (nowMs?.() ?? Date.now())) {
    PERSIST_PROOFS.delete(token)
    return false
  }
  const actual = entry.contextWindowAttestation
  return Boolean(actual && equalContextWindowAttestation(actual, expected))
}

function validateContextWindowAttestation(
  claim: CodevalancheDesktopCodexThreadPersistClaim,
  attestation: CodevalancheDesktopCodexContextWindowAttestationBinding,
): CodevalancheDesktopCodexContextWindowAttestationBinding {
  const snapshot = attestation.contextWindow
  const selection = classifyCodevalancheModelSelection(snapshot.selectedModelId)
  const identityModelMatches = selection.kind === "qualified"
    && selection.driverId === claim.identity.account.driverId
    && (claim.identity.modelId === selection.modelId || claim.identity.modelId === selection.qualifiedId)
  const expectedConnectionId = claim.identity.connectionId ?? deriveCodevalancheProviderConnection(claim.identity.account).connectionId
  if (
    !isBoundedProofIdentity(attestation.runId)
    || !isBoundedProofIdentity(attestation.toolCallId)
    || attestation.capabilityId !== "external_agent.run"
    || attestation.providerId !== "external-agent"
    || snapshot.format !== "codevalanche.codex_app_server.context_window.v1"
    || snapshot.status !== "exact"
    || snapshot.source !== "thread_token_usage_last"
    || !identityModelMatches
    || snapshot.connectionId !== expectedConnectionId
    || snapshot.threadId !== claim.threadId
    || !isBoundedProofIdentity(snapshot.turnId)
    || !Number.isSafeInteger(snapshot.activeContextTokens)
    || snapshot.activeContextTokens < 0
    || !(
      snapshot.modelContextWindowTokens === null
      || (
        Number.isSafeInteger(snapshot.modelContextWindowTokens)
        && snapshot.modelContextWindowTokens > 0
      )
    )
  ) throw new Error("codex_context_window_attestation_invalid")
  return {
    runId: attestation.runId,
    toolCallId: attestation.toolCallId,
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    contextWindow: { ...snapshot },
  }
}

function equalContextWindowAttestation(
  actual: CodevalancheDesktopCodexContextWindowAttestationBinding,
  expected: CodevalancheDesktopCodexContextWindowAttestationBinding,
): boolean {
  const left = actual.contextWindow
  const right = expected.contextWindow
  return actual.runId === expected.runId
    && actual.toolCallId === expected.toolCallId
    && expected.capabilityId === "external_agent.run"
    && expected.providerId === "external-agent"
    && left.format === right.format
    && left.status === right.status
    && left.source === right.source
    && left.selectedModelId === right.selectedModelId
    && left.connectionId === right.connectionId
    && left.threadId === right.threadId
    && left.turnId === right.turnId
    && left.activeContextTokens === right.activeContextTokens
    && left.modelContextWindowTokens === right.modelContextWindowTokens
}

function isBoundedProofIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
}

function refusal(code: CodevalancheDesktopCodexRuntimeIdentityRefusal): CodevalancheDesktopCodexRuntimeIdentityError {
  return new CodevalancheDesktopCodexRuntimeIdentityError(code)
}

function hasSafeAuthPermissions(stats: BigIntStats, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return true
  const uid = process.getuid?.()
  return uid !== undefined
    && stats.uid === BigInt(uid)
    && (stats.mode & BigInt(0o077)) === BigInt(0)
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code)
}

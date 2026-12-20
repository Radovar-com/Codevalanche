import { createHash } from "node:crypto"

export const CODEVALANCHE_CONVERSATION_TURN_LEDGER_VERSION = 1 as const
const CODEVALANCHE_CONVERSATION_TURN_WATERMARK_PREFIX = "ctv1" as const

/**
 * The four hash domains a conversation-turn ledger is built from.
 *
 * `ea39fa1a9` renamed all four at once, which makes them a SET rather than
 * four independent strings: the tenant/workspace/conversation domains decide
 * which directory the ledger lives in, the identity domain produces the
 * `identityHash` stamped on every record, and the record domain produces each
 * record's `digest` and therefore the whole hash chain. A ledger written by one
 * build is internally consistent under exactly one of these sets, and mixing
 * two of them cannot verify anything — it can only fail.
 */
export type CodevalancheConversationTurnHashDomains = {
  readonly identity: string
  readonly record: string
  readonly tenant: string
  readonly workspace: string
  readonly conversation: string
}

export const CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS: CodevalancheConversationTurnHashDomains = Object.freeze({
  identity: "codevalanche-conversation-turn-identity-v1",
  record: "codevalanche-conversation-turn-record-v1",
  tenant: "codevalanche-conversation-turn-tenant-v1",
  workspace: "codevalanche-conversation-turn-workspace-v1",
  conversation: "codevalanche-conversation-turn-conversation-v1",
})

/** The same four domains as they were spelled before the rename. */
export const CODEVALANCHE_CONVERSATION_TURN_LEGACY_HASH_DOMAINS: CodevalancheConversationTurnHashDomains = Object.freeze({
  identity: "creator-conversation-turn-identity-v1",
  record: "creator-conversation-turn-record-v1",
  tenant: "creator-conversation-turn-tenant-v1",
  workspace: "creator-conversation-turn-workspace-v1",
  conversation: "creator-conversation-turn-conversation-v1",
})

export type CodevalancheConversationTurnIdentity = {
  tenantId: string
  workspaceId: string
  conversationId: string
}

export type CodevalancheConversationTurnBranchAnchor = {
  sourceIdentity: CodevalancheConversationTurnIdentity
  sourceWatermark: string
}

export type CodevalancheConversationTurnHashes = {
  userMessageHash: string
  assistantMessageHash: string
  contextHash: string
  toolResultHash?: string | null
}

export type CodevalancheConversationTurnCanonicalMessage = {
  id: string
  body: string
  createdAt: string
}

export type CodevalancheConversationTurnReplayFact = {
  kind: "context" | "tool"
  source: string
  content: string
  contentHash: string
}

export type CodevalancheConversationTurnExecutedMetadata = {
  providerId: string
  selectedModelId: string
  executedModelId: string
  reasoningEffort: string | null
  requestedMode: string
  resolvedMode: string
  startedAt: string
  completedAt: string
  terminalStatus: "completed" | "completed_with_warnings" | "failed" | "cancelled"
  fallbackUsed: boolean
  responseContract: {
    status: "valid" | "recovered" | "fallback"
    invocationCount: number
    issue: string | null
  } | null
}

export type CodevalancheConversationTurnProviderOpaqueReference = {
  kind: string
  opaque: string
}

export type CodevalancheConversationTurnProcessOwner = {
  pid: number
  host: string
  processStartedAtMs: number
}

export type CodevalancheConversationTurnReservationHandle = {
  identityHash: string
  reservationId: string
  driverRunId: string
  turnKey: string
  baseRevision: number
  baseDigest: string | null
  baseWatermark: string | null
}

export type CodevalancheConversationAcceptedTurn = {
  revision: number
  watermark: string
  parentWatermark: string | null
  reservationId: string
  driverRunId: string
  runId: string
  turnKey: string
  acceptedAt: string
  userMessage: CodevalancheConversationTurnCanonicalMessage
  assistantMessage: CodevalancheConversationTurnCanonicalMessage
  replayFacts: CodevalancheConversationTurnReplayFact[]
  hashes: CodevalancheConversationTurnHashes
  executed: CodevalancheConversationTurnExecutedMetadata
  providerOpaqueReference: CodevalancheConversationTurnProviderOpaqueReference | null
}

export type CodevalancheConversationTurnReservationView = {
  handle: CodevalancheConversationTurnReservationHandle
  owner: CodevalancheConversationTurnProcessOwner
  reservedAt: string
  expiresAt: string
}

export type CodevalancheConversationTurnLedgerSnapshot = {
  identity: CodevalancheConversationTurnIdentity
  identityHash: string
  branchAnchor: CodevalancheConversationTurnBranchAnchor | null
  journalRevision: number
  journalDigest: string | null
  headWatermark: string | null
  activeReservation: CodevalancheConversationTurnReservationView | null
  acceptedTurns: CodevalancheConversationAcceptedTurn[]
  repairedTornTail: boolean
}

export type CodevalancheConversationTurnLedgerErrorCode =
  | "invalid_identity"
  | "invalid_input"
  | "ledger_busy"
  | "ledger_corrupt"
  | "ledger_identity_mismatch"
  | "branch_anchor_not_found"
  | "branch_anchor_conflict"
  | "reservation_busy"
  | "reservation_conflict"
  | "reservation_not_found"
  | "reservation_not_active"
  | "cas_conflict"
  | "watermark_not_ancestor"
  | "lease_compromised"

export class CodevalancheConversationTurnLedgerError extends Error {
  readonly code: CodevalancheConversationTurnLedgerErrorCode

  constructor(code: CodevalancheConversationTurnLedgerErrorCode, detail?: string) {
    super(detail ? `${code}:${detail}` : code)
    this.name = "CodevalancheConversationTurnLedgerError"
    this.code = code
  }
}

export function assertCodevalancheConversationTurnIdentity(
  identity: CodevalancheConversationTurnIdentity,
): CodevalancheConversationTurnIdentity {
  return {
    tenantId: assertCanonicalIdentifier(identity?.tenantId, "tenantId"),
    workspaceId: assertCanonicalIdentifier(identity?.workspaceId, "workspaceId"),
    conversationId: assertCanonicalIdentifier(identity?.conversationId, "conversationId"),
  }
}

export function buildCodevalancheConversationTurnIdentityHash(
  identity: CodevalancheConversationTurnIdentity,
  domains: CodevalancheConversationTurnHashDomains = CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
): string {
  const canonical = assertCodevalancheConversationTurnIdentity(identity)
  return sha256Hex(stableCodevalancheConversationTurnJson([
    domains.identity,
    canonical.tenantId,
    canonical.workspaceId,
    canonical.conversationId,
  ]))
}

export function hashCodevalancheConversationTurnValue(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

export function buildCodevalancheConversationTurnWatermark(revision: number, digest: string): string {
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "watermark_revision")
  }
  assertSha256Hex(digest, "watermark_digest")
  return `${CODEVALANCHE_CONVERSATION_TURN_WATERMARK_PREFIX}:${revision}:${digest}`
}

export function parseCodevalancheConversationTurnWatermark(watermark: string): {
  revision: number
  digest: string
} {
  const match = /^ctv1:([1-9]\d*):([a-f0-9]{64})$/.exec(watermark)
  const revision = match ? Number(match[1]) : Number.NaN
  if (!match || !Number.isSafeInteger(revision)) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "watermark")
  }
  return { revision, digest: match[2]! }
}

export function assertCodevalancheConversationTurnHashes(
  hashes: CodevalancheConversationTurnHashes,
): CodevalancheConversationTurnHashes {
  return {
    userMessageHash: assertSha256Hex(hashes?.userMessageHash, "userMessageHash"),
    assistantMessageHash: assertSha256Hex(hashes?.assistantMessageHash, "assistantMessageHash"),
    contextHash: assertSha256Hex(hashes?.contextHash, "contextHash"),
    ...(hashes?.toolResultHash === undefined
      ? {}
      : { toolResultHash: hashes.toolResultHash === null ? null : assertSha256Hex(hashes.toolResultHash, "toolResultHash") }),
  }
}

export function assertCodevalancheConversationTurnCanonicalMessage(
  message: CodevalancheConversationTurnCanonicalMessage,
  field: string,
): CodevalancheConversationTurnCanonicalMessage {
  const id = assertCanonicalIdentifier(message?.id, `${field}.id`)
  if (typeof message?.body !== "string" || message.body.length > 1_000_000) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", `${field}.body`)
  }
  return { id, body: message.body, createdAt: assertIsoDate(message.createdAt, `${field}.createdAt`) }
}

export function assertCodevalancheConversationTurnReplayFacts(
  facts: readonly CodevalancheConversationTurnReplayFact[] | undefined,
): CodevalancheConversationTurnReplayFact[] {
  if (!facts) return []
  if (!Array.isArray(facts) || facts.length > 64) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "replayFacts")
  }
  let totalCharacters = 0
  return facts.map((fact, index) => {
    if (fact?.kind !== "context" && fact?.kind !== "tool") {
      throw new CodevalancheConversationTurnLedgerError("invalid_input", `replayFacts.${index}.kind`)
    }
    const source = assertCanonicalIdentifier(fact.source, `replayFacts.${index}.source`)
    if (typeof fact.content !== "string" || fact.content.length > 32_000) {
      throw new CodevalancheConversationTurnLedgerError("invalid_input", `replayFacts.${index}.content`)
    }
    totalCharacters += fact.content.length
    if (totalCharacters > 256_000) {
      throw new CodevalancheConversationTurnLedgerError("invalid_input", "replayFacts.total")
    }
    const contentHash = assertSha256Hex(fact.contentHash, `replayFacts.${index}.contentHash`)
    if (contentHash !== hashCodevalancheConversationTurnValue(fact.content)) {
      throw new CodevalancheConversationTurnLedgerError("invalid_input", `replayFacts.${index}.hash_mismatch`)
    }
    return { kind: fact.kind, source, content: fact.content, contentHash }
  })
}

export function buildCodevalancheConversationTurnHashes(input: {
  userMessage: CodevalancheConversationTurnCanonicalMessage
  assistantMessage: CodevalancheConversationTurnCanonicalMessage
  replayFacts?: readonly CodevalancheConversationTurnReplayFact[]
}): CodevalancheConversationTurnHashes {
  const userMessage = assertCodevalancheConversationTurnCanonicalMessage(input.userMessage, "userMessage")
  const assistantMessage = assertCodevalancheConversationTurnCanonicalMessage(input.assistantMessage, "assistantMessage")
  const replayFacts = assertCodevalancheConversationTurnReplayFacts(input.replayFacts)
  const contextFacts = replayFacts.filter((fact) => fact.kind === "context")
  const toolFacts = replayFacts.filter((fact) => fact.kind === "tool")
  return {
    userMessageHash: sha256CodevalancheConversationTurnJson(["user-message-v1", userMessage]),
    assistantMessageHash: sha256CodevalancheConversationTurnJson(["assistant-message-v1", assistantMessage]),
    contextHash: sha256CodevalancheConversationTurnJson(["context-facts-v1", contextFacts]),
    toolResultHash: toolFacts.length > 0
      ? sha256CodevalancheConversationTurnJson(["tool-facts-v1", toolFacts])
      : null,
  }
}

export function assertCodevalancheConversationTurnExecutedMetadata(
  executed: CodevalancheConversationTurnExecutedMetadata,
): CodevalancheConversationTurnExecutedMetadata {
  const startedAt = assertIsoDate(executed?.startedAt, "startedAt")
  const completedAt = assertIsoDate(executed?.completedAt, "completedAt")
  if (Date.parse(completedAt) < Date.parse(startedAt)) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "completedAt_before_startedAt")
  }
  if (!["completed", "completed_with_warnings", "failed", "cancelled"].includes(executed?.terminalStatus)) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "terminalStatus")
  }
  if (typeof executed?.fallbackUsed !== "boolean") throw new CodevalancheConversationTurnLedgerError("invalid_input", "fallbackUsed")
  const responseContract = assertResponseContract(executed.responseContract)
  return {
    providerId: assertCanonicalIdentifier(executed.providerId, "providerId"),
    selectedModelId: assertCanonicalIdentifier(executed.selectedModelId, "selectedModelId"),
    executedModelId: assertCanonicalIdentifier(executed.executedModelId, "executedModelId"),
    reasoningEffort: executed.reasoningEffort === null
      ? null
      : assertCanonicalIdentifier(executed.reasoningEffort, "reasoningEffort"),
    requestedMode: assertCanonicalIdentifier(executed.requestedMode, "requestedMode"),
    resolvedMode: assertCanonicalIdentifier(executed.resolvedMode, "resolvedMode"),
    startedAt,
    completedAt,
    terminalStatus: executed.terminalStatus,
    fallbackUsed: executed.fallbackUsed,
    responseContract,
  }
}

export function isCodevalancheConversationAcceptedTurnModelAuthored(turn: CodevalancheConversationAcceptedTurn): boolean {
  return (turn.executed.terminalStatus === "completed" || turn.executed.terminalStatus === "completed_with_warnings") &&
    !turn.executed.fallbackUsed &&
    turn.executed.responseContract?.status !== "fallback"
}

export function assertCodevalancheConversationTurnProviderOpaqueReference(
  reference?: CodevalancheConversationTurnProviderOpaqueReference | null,
): CodevalancheConversationTurnProviderOpaqueReference | null {
  if (reference === undefined || reference === null) return null
  const kind = assertCanonicalIdentifier(reference.kind, "providerReference.kind")
  if (typeof reference.opaque !== "string" || reference.opaque.length < 1 || reference.opaque.length > 4_096) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "providerReference.opaque")
  }
  return { kind, opaque: reference.opaque }
}

export function stableCodevalancheConversationTurnJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value))
}

export function sha256CodevalancheConversationTurnJson(value: unknown): string {
  return sha256Hex(stableCodevalancheConversationTurnJson(value))
}

export function assertCanonicalIdentifier(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 256 ||
    value !== value.trim() ||
    hasControlCodeUnit(value)
  ) {
    throw new CodevalancheConversationTurnLedgerError("invalid_identity", field)
  }
  return value
}

function assertSha256Hex(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", field)
  }
  return value
}

function hasControlCodeUnit(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function assertIsoDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", field)
  }
  return value
}

function assertResponseContract(
  value: CodevalancheConversationTurnExecutedMetadata["responseContract"],
): CodevalancheConversationTurnExecutedMetadata["responseContract"] {
  if (value === null) return null
  if (!value || !["valid", "recovered", "fallback"].includes(value.status)) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "responseContract.status")
  }
  if (!Number.isSafeInteger(value.invocationCount) || value.invocationCount < 1 || value.invocationCount > 16) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "responseContract.invocationCount")
  }
  if (value.issue !== null && (typeof value.issue !== "string" || value.issue.length < 1 || value.issue.length > 4_000)) {
    throw new CodevalancheConversationTurnLedgerError("invalid_input", "responseContract.issue")
  }
  return { status: value.status, invocationCount: value.invocationCount, issue: value.issue }
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, nested]) => [key, sortJsonValue(nested)]),
  )
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

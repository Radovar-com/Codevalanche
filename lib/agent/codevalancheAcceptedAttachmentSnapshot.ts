import { createHash } from "node:crypto"
import {
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT,
} from "../codevalanche/workspace/workspaceChatAttachmentsCore.ts"

/** Supplied by the authorized run boundary, never by a picker or path in text. */
export type AcceptedAttachmentScope = Readonly<{
  tenantId: string; userId: string; workspaceId: string; conversationId: string
  runId: string; messageId: string; batchId: string
  driverId: string; modelId: string; connectionId: string; harnessId: string
  harnessConnectionId: string | null
}>
type AuthorizedAttachmentBytes = Readonly<{
  id: string; batchId: string; fileName: string; mimeType: string
  kind: "image" | "document"; bytes: Uint8Array
}>
export type AcceptedAttachmentReference = Readonly<{
  id: string; batchId: string; fileName: string; mimeType: string
  kind: "image" | "document"; sizeBytes: number; sha256: string
}>
type AcceptedAttachmentSnapshot = Readonly<{
  format: "codevalanche.accepted_attachments.v1"
  scope: AcceptedAttachmentScope
  attachments: readonly AcceptedAttachmentReference[]
  digest: string
}>
type VerifiedAttachmentReceipt = Readonly<{
  kind: "accepted"
  /** Canonical server receipt reader has verified the producing native ledger. */
  evidence: "verified-native-ledger"
  scope: AcceptedAttachmentScope
  snapshotDigest: string
}>
type AcceptedAttachmentReceipt = VerifiedAttachmentReceipt | { readonly kind: "unknown" | "refused" }

/**
 * L4 owns persistence and verified native receipt recovery. This service does
 * not invent a second outbox or infer acceptance from a transport's HTTP200.
 * prepare must atomically retain the first snapshot for this exact identity;
 * recordConsumed must be idempotent for that snapshot/receipt pair.
 */
export type AcceptedAttachmentSubmissionPorts = {
  resolveAuthorized(input: { readonly scope: AcceptedAttachmentScope; readonly attachmentIds: readonly string[] }): Promise<{
    readonly tenantId: string; readonly userId: string; readonly workspaceId: string
    readonly files: readonly AuthorizedAttachmentBytes[]
  }>
  prepare(snapshot: AcceptedAttachmentSnapshot): Promise<{
    readonly created: boolean; readonly consumed: boolean; readonly snapshot: AcceptedAttachmentSnapshot
  }>
  /** Receives immutable base64 from the last authorized read, not mutable files. */
  dispatch(input: {
    readonly snapshot: AcceptedAttachmentSnapshot
    readonly files: readonly Readonly<AcceptedAttachmentReference & { contentBase64: string }>[]
  }): Promise<void>
  readReceipt(scope: AcceptedAttachmentScope): Promise<AcceptedAttachmentReceipt>
  recordConsumed(snapshot: AcceptedAttachmentSnapshot, receipt: VerifiedAttachmentReceipt): Promise<void>
}

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
function fail(message: string): never { throw new Error(message) }

export function captureCodevalancheAcceptedAttachmentScope(scope: AcceptedAttachmentScope): AcceptedAttachmentScope {
  const captured = {
    tenantId: scope.tenantId, userId: scope.userId, workspaceId: scope.workspaceId,
    conversationId: scope.conversationId, runId: scope.runId, messageId: scope.messageId,
    batchId: scope.batchId, driverId: scope.driverId, modelId: scope.modelId,
    connectionId: scope.connectionId, harnessId: scope.harnessId,
    harnessConnectionId: scope.harnessConnectionId,
  }
  for (const [key, value] of Object.entries(captured)) {
    if (key === "harnessConnectionId" && value === null) continue
    if (typeof value !== "string" || !value || value.trim() !== value || value.length > 512) fail("attachment_scope_invalid")
  }
  return Object.freeze(captured)
}
const captureScope = captureCodevalancheAcceptedAttachmentScope
const sameScope = (left: AcceptedAttachmentScope, right: AcceptedAttachmentScope) => JSON.stringify(captureScope(left)) === JSON.stringify(captureScope(right))
function snapshotDigest(scope: AcceptedAttachmentScope, attachments: readonly AcceptedAttachmentReference[]) {
  return hash(JSON.stringify({ format: "codevalanche.accepted_attachments.v1", scope, attachments }))
}

/** Content/binding check only. The receipt must come from the canonical reader. */
export function matchesCodevalancheAcceptedAttachmentReceipt(
  snapshot: AcceptedAttachmentSnapshot,
  receipt: AcceptedAttachmentReceipt,
): receipt is VerifiedAttachmentReceipt {
  try {
    return receipt.kind === "accepted" && receipt.evidence === "verified-native-ledger"
      && snapshot.format === "codevalanche.accepted_attachments.v1"
      && snapshot.attachments.length > 0 && snapshot.attachments.length <= CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT
      && new Set(snapshot.attachments.map(file => file.id)).size === snapshot.attachments.length
      && snapshot.attachments.every(file => typeof file.id === "string" && file.id.length > 0 && file.id.length <= 96
        && file.batchId === snapshot.scope.batchId && typeof file.fileName === "string" && file.fileName.length > 0 && file.fileName.length <= 240
        && typeof file.mimeType === "string" && file.mimeType.length > 0 && file.mimeType.length <= 160
        && (file.kind === "image" || file.kind === "document")
        && file.kind === (file.mimeType.startsWith("image/") && !file.mimeType.includes("svg") ? "image" : "document")
        && Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0 && file.sizeBytes <= CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES
        && /^[a-f0-9]{64}$/.test(file.sha256))
      && sameScope(receipt.scope, snapshot.scope) && receipt.snapshotDigest === snapshot.digest
      && snapshotDigest(captureScope(snapshot.scope), snapshot.attachments) === snapshot.digest
  } catch { return false }
}

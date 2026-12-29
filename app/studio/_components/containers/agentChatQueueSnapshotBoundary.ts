import type { QueueAuthoritySnapshot } from "./agentChatQueueClientModel.ts"

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

const strings = (value: Record<string, unknown>, ...keys: string[]) => keys.every(key => typeof value[key] === "string")
const natural = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const nullableText = (value: unknown) => value === null || typeof value === "string"

function queueRow(row: unknown, kind: "rows" | "claims" | "steering") {
  if (!object(row) || !natural(row.revision) || !strings(row, "rowId", "snapshotSha256", "actor", "createdAt", "updatedAt", "idempotencyKey")) return false
  // Only the queue envelope and display fields belong here. The draft owner interprets the selection.
  const draft = row.payload
  if (!object(draft) || !strings(draft, "id", "body", "createdAt") ||
      !Array.isArray(draft.attachments) || !draft.attachments.every(object)) return false
  if (kind === "rows") return (row.held === undefined || typeof row.held === "boolean") &&
    (row.editing === undefined || typeof row.editing === "boolean")
  const delivery = row.delivery
  if (!object(delivery)) return false
  if (kind === "claims") return delivery.state === "claimed" && strings(delivery, "claimId", "claimantId") &&
    nullableText(delivery.startedAt) && nullableText(delivery.serverRunId) &&
    (delivery.serverRunKind === null || delivery.serverRunKind === "agent_loop" || delivery.serverRunKind === "desktop_agent")
  return delivery.state === "steering" && strings(delivery, "steerId", "deliveryId", "runId", "reservedAt") &&
    (delivery.outcome === "reserved" || delivery.outcome === "unknown" || delivery.outcome === "unresolved")
}

/** Older queues predate migration and capability metadata. Never manufacture row lists. */
export function readAgentChatQueueSnapshot(value: unknown, scope: Pick<QueueAuthoritySnapshot, "workspaceId" | "conversationId">) {
  if (!object(value)) return null
  const candidate = ("migration" in value && "capabilities" in value) ? value : {
    migration: null, capabilities: { liveInterjection: false }, ...value,
  }
  return isAgentChatQueueSnapshot(candidate, scope) ? candidate : null
}

/**
 * The first message can turn "draft-new" into a real conversation while the screen still shows the draft.
 * The engine then applies the intent there and answers with that queue: the work was done, not refused.
 * The view keeps its own scope check and does not show another conversation's rows.
 */
export function readAgentChatQueueIntentSnapshot(value: unknown, scope: Pick<QueueAuthoritySnapshot, "workspaceId" | "conversationId">) {
  const destination = scope.conversationId === "draft-new" && object(value) ? value.conversationId : null
  return typeof destination === "string" && /^cwc_idem_[a-f0-9]{48}$/u.test(destination)
    ? readAgentChatQueueSnapshot(value, { workspaceId: scope.workspaceId, conversationId: destination })
    : readAgentChatQueueSnapshot(value, scope)
}

/** Do not publish a partial snapshot or a queue from a different conversation. */
function isAgentChatQueueSnapshot(value: unknown,
  scope: Pick<QueueAuthoritySnapshot, "workspaceId" | "conversationId">): value is QueueAuthoritySnapshot {
  if (!object(value) || value.workspaceId !== scope.workspaceId.trim() || value.conversationId !== scope.conversationId.trim() ||
      typeof value.queueGeneration !== "string" || !value.queueGeneration.trim() || !natural(value.sequence) ||
      !object(value.capabilities) || typeof value.capabilities.liveInterjection !== "boolean") return false
  for (const kind of ["rows", "claims", "steering"] as const) {
    const rows = value[kind]
    if (kind === "steering" && rows === undefined) continue
    if (!Array.isArray(rows) || !rows.every(row => queueRow(row, kind))) return false
  }
  const { dispatchPaused, dispatchPauseReason, migration, previousFailure, draftTransfer, legacyConflict } = value
  if (dispatchPaused !== undefined && typeof dispatchPaused !== "boolean") return false
  if (dispatchPauseReason !== undefined && dispatchPauseReason !== "stopped" && dispatchPauseReason !== "could_not_start" &&
      dispatchPauseReason !== "previous_failed" && dispatchPauseReason !== "session_expired") return false
  if (migration !== null && (!object(migration) || !strings(migration, "importedAt", "sourceFingerprintSha256", "receiptSha256") ||
      !natural(migration.importedRowCount))) return false
  if (previousFailure !== undefined && (!object(previousFailure) || !strings(previousFailure, "rowId", "body"))) return false
  if (draftTransfer !== undefined && (!object(draftTransfer) || !strings(draftTransfer, "sourceGeneration", "destinationConversationId"))) return false
  return legacyConflict == null || (object(legacyConflict) && strings(legacyConflict, "legacySourceSha256", "observedAt", "quarantinedTo") &&
    (legacyConflict.kind === "legacy_advanced_after_migration" || legacyConflict.kind === "legacy_appeared_after_live_rows"))
}

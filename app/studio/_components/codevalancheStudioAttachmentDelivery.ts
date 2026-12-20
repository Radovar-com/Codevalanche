import { useRef } from "react"
import type { CodevalancheAgentStudioRunHistoryItem } from "@/lib/agent/codevalancheAgentStudioProjectionTypes.ts"
import type { CodevalancheAgentEvent } from "@/lib/agent/codevalancheAgentWireTypes.ts"
import {
  CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT,
  isCodevalancheDeliveredAttachmentCheckpoint,
  readCodevalancheNativeAttachmentsOutcomeFormat,
} from "@/lib/agent/codevalancheNativeAttachmentOutcome.ts"

type AttachmentIdentity = { id?: string | null; batchId?: string | null }
type DeliveryScope = { runId?: string | null; workspaceId: string; conversationId?: string | null }
type DeliveryRun = Pick<CodevalancheAgentStudioRunHistoryItem, "runId" | "workspaceId" | "conversationId" | "confirmedAttachments">
export type StudioAttachmentDelivery = "confirmed" | "unconfirmed"

export function refreshStudioAttachmentHistoryOnEvent(input: {
  event: CodevalancheAgentEvent
  workspaceId: string
  conversationId: string
  refresh: () => Promise<void>
}): Promise<void> | undefined {
  const { event, workspaceId, conversationId } = input
  if (event.kind !== "evidence.added" || event.payloadV !== 1 || !workspaceId || !conversationId) return
  const evidence = event.payload as { kind?: unknown; capabilityId?: unknown; toolCallId?: unknown; content?: unknown } | null
  if (evidence?.kind !== "artifact" || evidence.capabilityId !== "external_agent.run"
    || typeof evidence.content !== "string" || typeof evidence.toolCallId !== "string") return
  const delivered = readCodevalancheNativeAttachmentsOutcomeFormat(evidence.content) === CODEVALANCHE_NATIVE_ATTACHMENTS_DELIVERED_FORMAT
  if (!delivered && !isCodevalancheDeliveredAttachmentCheckpoint(evidence.content, {
    runId: event.runId, workspaceId, conversationId, toolCallId: evidence.toolCallId,
  })) return
  return input.refresh().catch(() => undefined)
}

export function useStudioAttachmentHistoryObservation(input: {
  workspaceId: string
  conversationId: string
  conversationKey: string
  modelAuthorityEpoch: string
  isCurrent: () => boolean
  refresh: () => Promise<void>
}) {
  const currentScope = useRef(input)
  currentScope.current = input

  return (conversationKey: string, event: CodevalancheAgentEvent) => {
    // The first Send keeps its New task callback after the conversation materializes.
    // Read the visible conversation while retaining the callback's workspace and authority.
    const scope = currentScope.current
    if (event.kind !== "evidence.added" || conversationKey !== scope.conversationKey
      || input.workspaceId !== scope.workspaceId || input.modelAuthorityEpoch !== scope.modelAuthorityEpoch
      || !scope.isCurrent()) return
    return refreshStudioAttachmentHistoryOnEvent({
      event, workspaceId: scope.workspaceId, conversationId: scope.conversationId, refresh: scope.refresh,
    })
  }
}

export function projectStudioAttachmentDelivery<T extends AttachmentIdentity>(
  attachments: T[],
  scope: DeliveryScope,
  history: readonly DeliveryRun[],
): Array<T & { delivery?: StudioAttachmentDelivery }> {
  if (!attachments.length || !scope.runId || !scope.workspaceId || !scope.conversationId) return attachments
  const run = history.find((row) => row.runId === scope.runId
    && row.workspaceId === scope.workspaceId && row.conversationId === scope.conversationId)
  const references = run?.confirmedAttachments
  return attachments.map((attachment) => ({
    ...attachment,
    delivery: attachment.id && attachment.batchId
      && Array.isArray(references)
      && references.some((entry) => entry?.id === attachment.id && entry.batchId === attachment.batchId)
      ? "confirmed" : "unconfirmed",
  }))
}

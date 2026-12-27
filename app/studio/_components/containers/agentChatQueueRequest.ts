import type { FetchLike, QueueAuthoritySnapshot } from "./agentChatQueueClientModel.ts"
import { readPromptQueue } from "../../../../lib/agent/codevalanchePromptQueueClient.generated.ts"
import { readAgentChatQueueSnapshot } from "./agentChatQueueSnapshotBoundary.ts"

export type AgentChatQueueEnqueueAttempt = Required<Pick<Parameters<typeof readQueueSnapshot>[0],
  "workspaceId" | "conversationId" | "observedGeneration" | "enqueueReceiptKey">>

async function readQueueSnapshot(input: Parameters<typeof readPromptQueue>[0] & { fetchImpl?: FetchLike }) {
  const payload = await readPromptQueue(input, input.fetchImpl)
  if (!payload) return null
  const snapshot = readAgentChatQueueSnapshot(payload.snapshot, input)
  if (!snapshot) return null
  const transfer = snapshot.draftTransfer
  if (transfer && (input.conversationId !== "draft-new" || transfer.sourceGeneration !== input.observedGeneration ||
      !/^cwc_idem_[a-f0-9]{48}$/u.test(transfer.destinationConversationId))) return null
  return { snapshot, enqueueReceipt: payload.enqueueReceipt }
}

export async function fetchQueueSnapshot(input: Omit<Parameters<typeof readQueueSnapshot>[0], "enqueueReceiptKey">): Promise<QueueAuthoritySnapshot | null> {
  return (await readQueueSnapshot(input))?.snapshot ?? null
}

/** Recover the exact attempted enqueue, including a message already consumed from the queue. */
export async function readAgentChatQueueEnqueueAfterLostResponse(input: AgentChatQueueEnqueueAttempt & {
  draftId: string
  fetchImpl?: FetchLike
}): Promise<{ snapshot: QueueAuthoritySnapshot | null; admitted: boolean }> {
  const result = await readQueueSnapshot(input).catch(() => null)
  if (!result) return { snapshot: null, admitted: false }
  const { snapshot, enqueueReceipt } = result
  const sequence = enqueueReceipt?.sequence
  if (typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0) return { snapshot, admitted: true }
  const admitted = [snapshot.rows, snapshot.claims, snapshot.steering]
    .some(rows => Array.isArray(rows) && rows.some(row => row?.payload?.id === input.draftId))
  return { snapshot, admitted }
}

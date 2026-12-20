import type { FetchLike, QueueAuthoritySnapshot } from "./agentChatQueueClientModel.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalanchePromptQueueReadUrl } from "../../../../lib/generated/contracts/agent-message/index.ts"
import type { AgentMessageResponses } from "../../../../lib/agent/codevalancheAgentMessage.generated.ts"

/**
 * The queue's own requests (28 Nov 2026, Ș3): a read, an intent (queue, edit,
 * remove, move), a queued row handed to the running agent. Each is a short
 * step inside the engine, so it waits as long as a local read, 35 s. Before,
 * an engine that never answered left the request, and the press that made it,
 * waiting forever. Now it ends as a lost answer, the case every caller already
 * settles by asking the queue what it holds (each intent carries its
 * idempotency key, so asking again cannot queue the words twice).
 */
export const queueFetch: FetchLike = (route, init) =>
  requestCodevalancheRoute(String(route), { ...init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })

export type AgentChatQueueEnqueueAttempt = Required<Pick<Parameters<typeof readQueueSnapshot>[0],
  "workspaceId" | "conversationId" | "observedGeneration" | "enqueueReceiptKey">>

async function readQueueSnapshot(input: Parameters<typeof codevalanchePromptQueueReadUrl>[1] & {
  workspaceId: string
  conversationId: string
  fetchImpl?: FetchLike
}) {
  const { workspaceId, conversationId, observedGeneration, enqueueReceiptKey } = input
  const url = codevalanchePromptQueueReadUrl(workspaceId, { conversationId, observedGeneration: observedGeneration || undefined, enqueueReceiptKey })
  const response = await (input.fetchImpl || queueFetch)(url, { cache: "no-store" })
  const payload = await response.json().catch(() => null) as
    (AgentMessageResponses["promptQueue.read"] & { snapshot?: QueueAuthoritySnapshot }) | null
  if (!response.ok || !payload || payload.ok !== true || !payload.snapshot) return null
  return { snapshot: payload.snapshot, enqueueReceipt: payload.enqueueReceipt }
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

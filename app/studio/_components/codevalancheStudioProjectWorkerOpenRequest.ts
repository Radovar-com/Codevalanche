export type CodevalancheProjectWorkerOpenRequest = {
  tenantId: string; userId: string; workspaceId: string; coordinatorConversationId: string
  conversationId: string; title: string; requestEventRef?: string
}
export const CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT = "codevalanche:project-worker-open"
let pending: CodevalancheProjectWorkerOpenRequest | null = null

/** Opening an existing task never creates or forks a conversation. */
export function requestCodevalancheProjectWorkerOpen(request: CodevalancheProjectWorkerOpenRequest): void {
  if (!request.conversationId || request.conversationId === request.coordinatorConversationId) return
  pending = { ...request }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CODEVALANCHE_PROJECT_WORKER_OPEN_EVENT))
}

export function takeCodevalancheProjectWorkerOpen(scope: Omit<CodevalancheProjectWorkerOpenRequest, "title" | "requestEventRef">): CodevalancheProjectWorkerOpenRequest | null {
  if (!pending || scope.conversationId !== scope.coordinatorConversationId
    || pending.tenantId !== scope.tenantId || pending.userId !== scope.userId
    || pending.workspaceId !== scope.workspaceId || pending.coordinatorConversationId !== scope.coordinatorConversationId) return null
  const request = pending
  pending = null
  return request
}

/** A project/account left before its coordinator was ready must not reopen an old task on return. */
export function discardCodevalancheProjectWorkerOpen(scope: Pick<CodevalancheProjectWorkerOpenRequest, "tenantId" | "userId" | "workspaceId"> & { coordinatorConversationId: string | null }): void {
  if (pending?.tenantId === scope.tenantId && pending.userId === scope.userId
    && pending.workspaceId === scope.workspaceId && pending.coordinatorConversationId === scope.coordinatorConversationId) pending = null
}

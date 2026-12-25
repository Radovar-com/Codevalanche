import { useEffect, useState } from "react"
import { listCodevalancheAgentStudioPendingApprovals } from "@/lib/agent/codevalancheAgentStudioPendingApproval"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection"

/**
 * What the person picked or typed on a waiting request and has not sent, so another conversation can be
 * looked at meanwhile. In this window's memory only, never in any storage: an answer may hold a secret.
 */
const MAX_DRAFTS = 20
const drafts = new Map<string, unknown>()

type AskingRun = Pick<CodevalancheAgentStudioProjection, "runId" | "pendingUserQuestion" | "pendingApproval" | "olderPendingApprovals">

/** The signed-in account's conversation in its project; JSON holds no line break, so the parts cannot run together. */
export function studioRequestDraftScope(subject: { tenantId: string; userId: string } | null | undefined, workspaceId: string | null | undefined, conversationId: string): string | null {
  return subject && workspaceId ? `${JSON.stringify([subject.tenantId, subject.userId])}\n${JSON.stringify([workspaceId, conversationId])}\n` : null
}

/** The requests that wait in this conversation now. The occurrence keeps a reused request id from finding an older answer. */
export function studioRequestDraftKeys(scope: string | null | undefined, projection: AskingRun | null) {
  const question = projection?.pendingUserQuestion
  const key = (kind: string, requestId: string, occurrence: string | undefined) => `${scope}${JSON.stringify([kind, projection?.runId, requestId, occurrence])}`
  return {
    question: scope && question?.status === "waiting" ? key("question", question.requestId, question.requestedAt) : undefined,
    /** By approval id: one turn can wait on several commands at once, each with its own words. */
    approvals: new Map(scope ? listCodevalancheAgentStudioPendingApprovals(projection)
      .map(approval => [approval.approvalId, key("approval", approval.approvalId, approval.expectedRequestEventRef)] as const) : []),
  }
}

/** Forgets other accounts' drafts and, once the conversation's run is read, those of requests that no longer wait. */
export function forgetSettledStudioRequestDrafts(scope: string, projection: AskingRun | null) {
  const account = scope.slice(0, scope.indexOf("\n") + 1)
  const { question, approvals } = studioRequestDraftKeys(scope, projection)
  const waiting = new Set([question, ...approvals.values()])
  for (const key of drafts.keys()) {
    if (!key.startsWith(account) || (projection && key.startsWith(scope) && !waiting.has(key))) drafts.delete(key)
  }
}

/** `useState` whose value outlives the row; without a key it is only that. Sending forgets it, a refused answer is kept again. */
export function useStudioRequestDraft<T>(key: string | undefined, initial: () => T, sending: boolean) {
  const [untouched] = useState(initial)
  const [value, setValue] = useState<T>(() => key && drafts.has(key) ? drafts.get(key) as T : untouched)
  useEffect(() => {
    if (!key || value === untouched) return
    drafts.delete(key)
    if (sending) return
    drafts.set(key, value)
    if (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value!)
  }, [key, value, untouched, sending])
  return [value, setValue] as const
}

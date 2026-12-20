import type {
  CodevalancheAgentApprovalPayload,
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
  CodevalancheAgentUserQuestionProjection,
} from "./codevalancheAgentPlatformKernel.ts"

import type { AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"

export type CodevalancheAgentHumanResponseExpectedRequest = Readonly<
  Pick<AgentMessageRequests["runs.approve"], "expectedRequestEventRef" | "expectedRequestRevision">
>

export function requestOccurrence(event: CodevalancheAgentEvent): CodevalancheAgentHumanResponseExpectedRequest {
  return { expectedRequestEventRef: `native-request:${event.runId}:${event.seq}`, expectedRequestRevision: event.seq }
}

export function readNativeRequestRunId(requestEventRef?: string | null): string | null {
  return /^native-request:(.+):[1-9]\d*$/u.exec(requestEventRef ?? "")?.[1] ?? null
}

export function projectHumanQuestionRequest(question: CodevalancheAgentUserQuestionProjection | null | undefined, events: readonly CodevalancheAgentEvent[]) {
  if (!question) return question
  const event = [...events].reverse().find(event => {
    if (event.kind !== "user_question.requested" || !event.payload || typeof event.payload !== "object") return false
    const payload = event.payload as Record<string, unknown>
    return payload.requestId === question.requestId && payload.toolCallId === question.toolCallId && payload.providerId === question.providerId
  })
  return event ? { ...question, ...requestOccurrence(event) } : question
}

export function findPendingRemoteApproval(
  state: Pick<CodevalancheAgentRunState, "pendingApprovalIds">,
  events: readonly CodevalancheAgentEvent[],
): (CodevalancheAgentHumanResponseExpectedRequest & { approvalId: string; scope: "remote.execute" }) | null {
  const pending = new Set(state.pendingApprovalIds)
  for (const event of [...events].reverse()) {
    if (event.kind !== "approval.requested") continue
    const payload = event.payload as Partial<CodevalancheAgentApprovalPayload>
    if (payload.scope !== "remote.execute") continue
    const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : ""
    if (pending.has(approvalId)) return { approvalId, scope: "remote.execute", ...requestOccurrence(event) }
  }
  const fallback = state.pendingApprovalIds.find((id) => id.includes("remote_execute"))
  return fallback ? { approvalId: fallback, scope: "remote.execute" } : null
}

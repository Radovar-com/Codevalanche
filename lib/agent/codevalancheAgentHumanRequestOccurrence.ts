import type {
  CodevalancheAgentEvent,
  CodevalancheAgentRunState,
  CodevalancheAgentUserQuestionProjection,
} from "./codevalancheAgentPlatformKernel.ts"

import { isApprovalId } from "../generated/contracts/agent-actions/index.ts"
import { isRecord } from "../isRecord.ts"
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
    if (event.kind !== "user_question.requested" || !isRecord(event.payload)) return false
    const payload = event.payload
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
    const payload = event.payload
    if (!isRecord(payload) || !isApprovalId(payload.approvalId) || !pending.delete(payload.approvalId)) continue
    if (payload.scope === "remote.execute") return { approvalId: payload.approvalId, scope: payload.scope, ...requestOccurrence(event) }
  }
  return null
}

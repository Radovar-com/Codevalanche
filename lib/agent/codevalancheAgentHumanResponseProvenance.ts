import { createHash } from "node:crypto"
import { stableCodevalancheAgentApiJson } from "./codevalancheAgentPersistedJson.ts"
import type { CodevalancheAgentApprovalPayload, CodevalancheAgentEvent, CodevalancheAgentUserQuestionAnswers } from "./codevalancheAgentPlatformKernel.ts"

type CodevalancheAgentHumanResponseDecision = Readonly<{
  kind: "approval"; approvalId: string; scope: CodevalancheAgentApprovalPayload["scope"]
  grant: CodevalancheAgentApprovalPayload["grant"]; batched: boolean; boundary?: CodevalancheAgentApprovalPayload["boundary"]
}> | Readonly<{ kind: "question"; requestId: string; answersSha256: string }>
export type { CodevalancheAgentHumanResponseExpectedRequest } from "./codevalancheAgentHumanRequestOccurrence.ts"
type CodevalancheAgentHumanResponseProvenance = Readonly<{
  format: "codevalanche.human_response.v1"; intentReceiptRef: string; requestEventRef: string
  requestRevision: number; actorId: string; decisionSha256: string
}>
type CodevalancheAgentHumanResponsePreparation = Readonly<{
  runId: string; request: CodevalancheAgentEvent; decision: CodevalancheAgentHumanResponseDecision
}>
/** Private server dependency only. Never resolved from action JSON or actor.kind. */
export type CodevalancheAgentHumanResponsePort = Readonly<{
  prepare(input: CodevalancheAgentHumanResponsePreparation): CodevalancheAgentHumanResponseProvenance
}>
const sha = (value: unknown) => createHash("sha256").update(stableCodevalancheAgentApiJson(value)).digest("hex")
/** Same portable identity as projectsNativeEventRef, without importing Projects. */
function humanRequestEventRef(event: CodevalancheAgentEvent): string {
  return `projects-native:${event.runId}:${event.seq}:${sha(event)}`
}
const humanResponseDecisionSha256 = (decision: CodevalancheAgentHumanResponseDecision): string => sha(decision)
export const humanResponseAnswersSha256 = (answers: CodevalancheAgentUserQuestionAnswers): string => sha(answers)

export function createCodevalancheAgentHumanResponsePreparer(input: {
  port?: CodevalancheAgentHumanResponsePort
  currentEvents(): readonly CodevalancheAgentEvent[]
  runId(): string | null
  actorId(): string
}) {
  return (decision: CodevalancheAgentHumanResponseDecision) => {
    if (!input.port) return undefined
    const request = [...input.currentEvents()].reverse().find(event => {
      if (!event.payload || typeof event.payload !== "object") return false
      const payload = event.payload as Record<string, unknown>
      return decision.kind === "approval" ? event.kind === "approval.requested" && payload.approvalId === decision.approvalId && payload.scope === decision.scope
        : event.kind === "user_question.requested" && payload.requestId === decision.requestId
    })
    const runId = input.runId()
    if (!request || !runId) throw new Error("codevalanche_agent_human_response_request_missing")
    return prepareCodevalancheAgentHumanResponse({ port: input.port, runId, request, decision, actorId: input.actorId() })
  }
}

/** Called synchronously only after the canonical mutator's own request guards. */
function prepareCodevalancheAgentHumanResponse(input: CodevalancheAgentHumanResponsePreparation & {
  port?: CodevalancheAgentHumanResponsePort; actorId: string
}): CodevalancheAgentHumanResponseProvenance | undefined {
  if (!input.port) return undefined
  const request = structuredClone(input.request), decision = structuredClone(input.decision)
  const value: unknown = input.port.prepare(Object.freeze({ runId: input.runId, request: Object.freeze(request), decision: Object.freeze(decision) }))
  if (value && typeof value === "object" && "then" in value) {
    void Promise.resolve(value).catch(() => {})
    throw new Error("codevalanche_agent_human_response_async")
  }
  const keys = ["format", "intentReceiptRef", "requestEventRef", "requestRevision", "actorId", "decisionSha256"]
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error("codevalanche_agent_human_response_invalid")
  const marker = value as CodevalancheAgentHumanResponseProvenance
  if (marker.format !== "codevalanche.human_response.v1" || typeof marker.intentReceiptRef !== "string"
    || !marker.intentReceiptRef.trim() || marker.intentReceiptRef.length > 2048 || marker.actorId !== input.actorId
    || marker.requestEventRef !== humanRequestEventRef(input.request) || marker.requestRevision !== input.request.seq
    || input.request.runId !== input.runId || marker.decisionSha256 !== humanResponseDecisionSha256(input.decision)) {
    throw new Error("codevalanche_agent_human_response_invalid")
  }
  return Object.freeze({ ...marker })
}

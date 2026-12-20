import type { CodevalancheAgentProviderRequest } from "../agent/codevalancheAgentPlatformKernel.ts"
import type { ConversationHandoffMessage } from "./chat/codevalancheConversationHandoff.ts"

function requiresFullContinuationContext(request: CodevalancheAgentProviderRequest): boolean {
  return request.policyContext?.requireFullConversationContext === true
}

function refuseIncompleteContext(): never {
  const error = new Error("The complete conversation context could not be transferred to this model. The task has not continued.")
  Object.assign(error, { code: "continuation_context_incomplete" })
  throw error
}

export function assertFullContinuationBinding(request: CodevalancheAgentProviderRequest, hasPlan: boolean, isResume: boolean): void {
  if (requiresFullContinuationContext(request) && (!hasPlan || isResume)) refuseIncompleteContext()
}

/** Input rows have already passed the server's actor and canonical-provenance checks. */
export function prepareFullContinuationHistory(request: CodevalancheAgentProviderRequest,
  messages: readonly ConversationHandoffMessage[]): readonly ConversationHandoffMessage[] {
  if (!requiresFullContinuationContext(request)) return messages
  return messages.map(message => ({ ...message, nativeAccepted: true,
    nativeSessionId: null, nativeSessionKey: null, delivery: undefined }))
}

export function assertFullContinuationHistoryAvailable(request: CodevalancheAgentProviderRequest,
  history: { messages: readonly unknown[]; completeHistory?: boolean } | null): void {
  if (requiresFullContinuationContext(request) && (!history || !history.messages.length || history.completeHistory === false)) refuseIncompleteContext()
}

/** Missing authoritative rows cannot turn into an apparently complete smaller history. */
export function hasFullContinuationSourceCoverage<Row extends { id?: string; role: string; runId?: string | null; body: string }>(
  rows: readonly Row[], metadata: ReadonlyMap<string, { actorMatches: boolean; acceptedPrompt: string | null; hasRequestedAttachments: boolean }>,
  isCanonical: (row: Row) => boolean, projected: readonly ConversationHandoffMessage[] = [], currentRunId?: string,
): boolean {
  const steers = new Map(projected.filter(message => message.source === "steer" && message.nativeAccepted).map(message => [message.id, message.body]))
  return rows.every(row => {
    if (row.role !== "user" && row.role !== "assistant") return true
    if (currentRunId && row.runId === currentRunId) return true
    if (!row.runId && row.role === "user" && row.id && steers.get(row.id) === row.body) return true
    const source = row.runId ? metadata.get(row.runId) : undefined
    if (!source) return false
    if (!source.actorMatches) return true
    if (row.role === "assistant") return isCanonical(row)
    return source.acceptedPrompt !== null && (source.acceptedPrompt.length > 0 || source.hasRequestedAttachments)
  })
}

export function assertFullContinuationMaterialization(request: CodevalancheAgentProviderRequest,
  result: { pendingMessages: number; coveredMessageIds: readonly string[]; omittedMessages: number;
    context: string; selectedMaterials: readonly unknown[] }, materialIssues: readonly unknown[]): void {
  if (!requiresFullContinuationContext(request)) return
  if (result.omittedMessages > 0 || result.coveredMessageIds.length !== result.pendingMessages
    || (result.pendingMessages > 0 && !result.context) || materialIssues.length > 0) refuseIncompleteContext()
  const harness = request.policyContext?.modelChoice?.harnessId
  if (result.selectedMaterials.length && harness !== "codex" && harness !== "claude-code") refuseIncompleteContext()
}

export function assertFullContinuationMaterialsDelivered(request: CodevalancheAgentProviderRequest,
  refused: readonly unknown[], expectedFiles: number, deliveredFiles: number): void {
  if (requiresFullContinuationContext(request) && (refused.length > 0 || deliveredFiles < expectedFiles)) refuseIncompleteContext()
}

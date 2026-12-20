import type { BuildCodevalancheAgentStudioProjectionInput } from "./codevalancheAgentStudioProjectionTypes.ts"
import type { CodevalancheSubscriptionQuotaCheckpointProjection } from "../ai/subscriptionQuota.ts"
import { readCodevalancheAgentSubscriptionQuotaDetails } from "./codevalancheAgentSubscriptionQuotaContract.ts"

export type QuotaPause = {
  runId: string
  workspaceId: string
  conversationId: string
  toolCallId: string
  provider: string
  failedModelId: string
  connectionId: string | null
  observedAt: string | null
  resetAt: string | null
}

function instant(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
    || !Number.isFinite(Date.parse(value))) return null
  // Date.parse rolls a nonexistent calendar day into the next month.
  const day = value.slice(0, 10)
  return new Date(day).toISOString().slice(0, 10) === day ? value : null
}

// A resolved quota result alone can precede a refused checkpoint. Only expose
// the matching journal pause, never the tool input or an account from the picker.
export function readQuotaPause({ state, events }: BuildCodevalancheAgentStudioProjectionInput): QuotaPause | undefined {
  if (!state.runId || !state.workspace?.conversationId || state.status !== "running" || state.cancelRequested
    || state.pendingApprovalIds.length || !events?.length) return
  const tool = state.toolCalls.at(-1)
  if (tool?.status !== "resolved") return
  const details = readCodevalancheAgentSubscriptionQuotaDetails(tool.output)
  if (!details || state.toolCalls.some(call => call.status === "requested" || call.status === "running")) return

  let resolved = 0
  let seq = 0
  let checkpoint: CodevalancheSubscriptionQuotaCheckpointProjection | undefined
  for (const event of events) {
    if (event.runId !== state.runId) continue
    const payload = event.payload as { toolCallId?: string; pauseKind?: string; quotaCheckpoint?: CodevalancheSubscriptionQuotaCheckpointProjection } | null
    if (event.kind === "tool.resolved" && payload?.toolCallId === tool.toolCallId) resolved = Math.max(resolved, event.seq)
    if (event.kind === "run.checkpointed" && payload?.pauseKind === "subscription_quota" && event.seq > seq) {
      checkpoint = payload.quotaCheckpoint
      seq = event.seq
    }
  }
  if (!resolved || seq <= resolved || checkpoint?.status !== "paused_quota"
    || checkpoint.resumePolicy !== "redispatch_same_request" || checkpoint.provider !== details.provider
    || checkpoint.authRoute !== details.authRoute || checkpoint.modelId !== details.modelId) return
  type Binding = { driverId?: string; connectionId?: string }
  const input = tool.input as { pickedChoice?: Binding; modelChoice?: Binding } | undefined
  const choice = input?.pickedChoice ?? input?.modelChoice
  const binding = state.turnModel === undefined ? state.engine : state.turnModel
  const connectionId = choice?.driverId === details.provider && typeof choice.connectionId === "string" && choice.connectionId.trim()
    && binding?.modelChoice?.driverId === details.provider && binding.modelChoice.connectionId === choice.connectionId
    ? choice.connectionId : null
  const observedAt = instant(details.observedAt)
  const resetAt = checkpoint.resetAt === details.resetAt ? instant(checkpoint.resetAt) : null
  return {
    runId: state.runId, workspaceId: state.workspace.id, conversationId: state.workspace.conversationId,
    toolCallId: tool.toolCallId, provider: details.provider, failedModelId: details.modelId, connectionId,
    observedAt,
    resetAt: observedAt && resetAt && Date.parse(resetAt) > Date.parse(observedAt) ? resetAt : null,
  }
}

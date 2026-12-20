import { createLogger } from "./logger.ts"

export interface AiUsageEvent {
  model: string
  provider: "gemini" | "openai" | string
  tokensIn: number
  tokensOut: number
  latencyMs: number
  actor: { tenantId: string; userId: string }
  requestId: string
  outcome: "success" | "failure"
}

type AiUsageLogFields = {
  aiUsageModel: string
  aiUsageProvider: string
  aiUsageTokensIn: number
  aiUsageTokensOut: number
  aiUsageLatencyMs: number
  actorTenantId: string
  actorUserId: string
  requestId: string
  outcome: AiUsageEvent["outcome"]
}

const aiUsageLogger = createLogger("ai.usage")

export function emitAiUsage(event: AiUsageEvent): void {
  aiUsageLogger.info(buildAiUsageLogFields(event), "AI usage attested.")
}

function buildAiUsageLogFields(event: AiUsageEvent): AiUsageLogFields {
  return {
    aiUsageModel: event.model,
    aiUsageProvider: event.provider,
    aiUsageTokensIn: event.tokensIn,
    aiUsageTokensOut: event.tokensOut,
    aiUsageLatencyMs: event.latencyMs,
    actorTenantId: event.actor.tenantId,
    actorUserId: event.actor.userId,
    requestId: event.requestId,
    outcome: event.outcome,
  }
}

import { type CodevalancheSubscriptionQuotaDetails } from "../ai/subscriptionQuota.ts"

export function hasCodevalancheAgentSubscriptionQuotaPause(
  toolCalls: readonly Readonly<{ status: string; output?: unknown }>[],
) {
  return toolCalls.some((toolCall) => (
    toolCall.status === "resolved" && readCodevalancheAgentSubscriptionQuotaDetails(toolCall.output) !== null
  ))
}

export function readCodevalancheAgentSubscriptionQuotaDetails(
  output: unknown,
): CodevalancheSubscriptionQuotaDetails | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null
  const quota = (output as { codevalancheSubscriptionQuota?: unknown }).codevalancheSubscriptionQuota
  if (!quota || typeof quota !== "object" || Array.isArray(quota)) return null
  const record = quota as { format?: unknown; details?: unknown }
  if ((record.format !== "codevalanche-agent-subscription-quota/v1"
      && record.format !== "creator-agent-subscription-quota/v1") ||
    !record.details || typeof record.details !== "object" || Array.isArray(record.details)) return null
  const details = record.details as Record<string, unknown>
  if (typeof details.provider !== "string" || typeof details.modelId !== "string" ||
    typeof details.authRoute !== "string") return null
  return details as CodevalancheSubscriptionQuotaDetails
}


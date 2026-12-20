import {
  isCodevalancheSubscriptionQuotaExhaustedError,
  type CodevalancheSubscriptionQuotaDetails,
} from "../ai/subscriptionQuota.ts"
import type { CodevalancheAgentProviderResult, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"

export function buildCodevalancheAgentSubscriptionQuotaResult(error: unknown): CodevalancheAgentProviderResult | null {
  if (!isCodevalancheSubscriptionQuotaExhaustedError(error)) return null
  return {
    ok: true,
    output: {
      codevalancheSubscriptionQuota: {
        format: "codevalanche-agent-subscription-quota/v1",
        details: error.quota,
      },
    },
  }
}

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

/**
 * N28, 13 Oct 2026: WHEN A RUN WHOSE USAGE-LIMIT PAUSE WAS REFUSED MAY END.
 *
 * The run owner records a usage limit as its tool call's result (above); the
 * pause a resume is fenced by is written after that, by the checkpoint layer.
 * When that write is refused the run is parked on a pause that does not exist,
 * and the owner ends it (`failRunAtRefusedQuotaPause`) `failed`, the refusal as
 * its reason -- never finished, never resent. Only that run: still running,
 * its LATEST tool call the resolved usage limit, nothing else open (no tool
 * requested or running, no approval pending). Any other state is not a refused
 * pause and is refused by name. The reason is the refusal's own
 * `workspace_subscription_quota_*` code, which the Studio reads as a sentence
 * (N25).
 */
export function readCodevalancheAgentRefusedQuotaPauseFailure(
  state: CodevalancheAgentRunState,
  refusal: string,
): Readonly<{ reason: string }> {
  const latest = state.toolCalls.at(-1)
  if (state.status !== "running" || state.pendingApprovalIds.length > 0 || latest?.status !== "resolved"
    || readCodevalancheAgentSubscriptionQuotaDetails(latest.output) === null
    || state.toolCalls.some((toolCall) => toolCall.status === "requested" || toolCall.status === "running")) {
    throw new Error("codevalanche_agent_quota_pause_refusal_state_invalid")
  }
  if (!/^workspace_subscription_quota_[a-z0-9_]+$/u.test(refusal)) {
    throw new Error("codevalanche_agent_quota_pause_refusal_reason_invalid")
  }
  return Object.freeze({ reason: refusal })
}

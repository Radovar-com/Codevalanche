import {
  CODEVALANCHE_DESKTOP_AI_PROVIDERS,
  type CodevalancheDesktopAiProviderId,
} from "../desktop/codevalancheDesktopProviderCatalog.ts"
import {
  CodevalancheSubscriptionQuotaExhaustedError,
  type CodevalancheSubscriptionQuotaDetails,
} from "./subscriptionQuota.ts"

export type CodevalancheSubscriptionQuotaProviderPolicy = Readonly<{
  providerId: CodevalancheDesktopAiProviderId
  authRoute: string
  quotaNormalization: "required"
  durableResume: "required"
  apiKeyFallback: "forbidden"
}>

const POLICIES = Object.freeze({
  codex: policy("codex", "codex_chatgpt_subscription"),
  "anthropic-cli": policy("anthropic-cli", "claude_subscription"),
  "zai-plan": policy("zai-plan", "zai_coding_plan_subscription"),
} satisfies Record<string, CodevalancheSubscriptionQuotaProviderPolicy>)

/**
 * Server-owned quota capability registry. A new remote_subscription catalog
 * entry cannot become runnable until this census receives an explicit policy.
 */
export function assertCodevalancheSubscriptionQuotaProviderPolicyCensus(): readonly CodevalancheSubscriptionQuotaProviderPolicy[] {
  const subscriptionIds = CODEVALANCHE_DESKTOP_AI_PROVIDERS
    .filter((provider) => provider.kind === "remote_subscription")
    .map((provider) => provider.id)
    .sort()
  const policyIds = Object.keys(POLICIES).sort()
  if (JSON.stringify(subscriptionIds) !== JSON.stringify(policyIds)) {
    throw new Error(
      `codevalanche_subscription_quota_policy_census_mismatch:${subscriptionIds.join(",")}:${policyIds.join(",")}`,
    )
  }
  return policyIds.map((providerId) => POLICIES[providerId as keyof typeof POLICIES])
}

export function getCodevalancheSubscriptionQuotaProviderPolicy(
  providerId: string,
): CodevalancheSubscriptionQuotaProviderPolicy {
  assertCodevalancheSubscriptionQuotaProviderPolicyCensus()
  const candidate = POLICIES[providerId as keyof typeof POLICIES]
  if (!candidate) throw new Error(`codevalanche_subscription_quota_policy_missing:${providerId}`)
  return candidate
}

export function createCodevalancheSubscriptionQuotaError(input: {
  providerId: string
  modelId: string
  resetAt?: string | null
  rateLimitType?: string | null
  observedAt?: string
  promptAccepted: boolean
  partialOutput: boolean
  exactContinuationHandle?: CodevalancheSubscriptionQuotaDetails["exactContinuationHandle"]
  continuity?: CodevalancheSubscriptionQuotaDetails["continuity"]
}): CodevalancheSubscriptionQuotaExhaustedError {
  const provider = getCodevalancheSubscriptionQuotaProviderPolicy(input.providerId)
  return new CodevalancheSubscriptionQuotaExhaustedError({
    provider: provider.providerId,
    modelId: input.modelId,
    authRoute: provider.authRoute,
    resetAt: input.resetAt ?? null,
    rateLimitType: input.rateLimitType ?? null,
    observedAt: input.observedAt ?? new Date().toISOString(),
    promptAccepted: input.promptAccepted,
    partialOutput: input.partialOutput,
    exactContinuationHandle: input.exactContinuationHandle ?? null,
    continuity: input.continuity ?? null,
  })
}

function policy(
  providerId: CodevalancheDesktopAiProviderId,
  authRoute: string,
): CodevalancheSubscriptionQuotaProviderPolicy {
  return Object.freeze({
    providerId,
    authRoute,
    quotaNormalization: "required",
    durableResume: "required",
    apiKeyFallback: "forbidden",
  })
}

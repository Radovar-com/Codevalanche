const CODEVALANCHE_SUBSCRIPTION_QUOTA_ERROR_CODE = "subscription_quota_exhausted" as const

export type CodevalancheSubscriptionQuotaDetails = Readonly<{
  provider: string
  modelId: string
  authRoute: string
  resetAt: string | null
  rateLimitType: string | null
  observedAt: string
  promptAccepted: boolean
  partialOutput: boolean
  exactContinuationHandle: Readonly<{ kind: string; id: string }> | null
  continuity: Readonly<{ kind: string; id: string }> | null
}>

export type CodevalancheSubscriptionQuotaRequestSnapshot = Readonly<{
  modelId: string
  prompt: unknown
  systemInstruction: string | null
  responseFormat: "text" | "json"
  jsonSchema: unknown | null
  reasoningEffort: string | null
  temperature: number | null
  maxOutputTokens: number | null
}>

const requestSnapshotByQuotaError = new WeakMap<object, CodevalancheSubscriptionQuotaRequestSnapshot>()

export type CodevalancheSubscriptionQuotaCheckpointProjection = Readonly<{
  checkpointId: string
  status: "paused_quota" | "claimed" | "started" | "resumed" | "completed" | "ambiguous" | "cancelled"
  provider: string
  modelId: string
  authRoute: string
  resetAt: string | null
  rateLimitType: string | null
  resumePolicy: "redispatch_same_request" | "continue_exact_inflight" | "user_review_required"
  physicalAttemptCount: number
}>

/**
 * A provider-native subscription window exhaustion. This is deliberately not
 * an API 429, a spend cap, or a transient network error: retry/fallback layers
 * must preserve it for the durable pause/resume owner.
 */
export class CodevalancheSubscriptionQuotaExhaustedError extends Error {
  readonly code = CODEVALANCHE_SUBSCRIPTION_QUOTA_ERROR_CODE
  readonly quota: CodevalancheSubscriptionQuotaDetails

  constructor(details: CodevalancheSubscriptionQuotaDetails) {
    super(CODEVALANCHE_SUBSCRIPTION_QUOTA_ERROR_CODE)
    this.name = "CodevalancheSubscriptionQuotaExhaustedError"
    assertSubscriptionQuotaDetails(details)
    this.quota = Object.freeze({
      ...details,
      exactContinuationHandle: details.exactContinuationHandle
        ? Object.freeze({ ...details.exactContinuationHandle })
        : null,
      continuity: details.continuity ? Object.freeze({ ...details.continuity }) : null,
    })
  }
}

export function attachCodevalancheSubscriptionQuotaRequestSnapshot(
  error: unknown,
  request: CodevalancheSubscriptionQuotaRequestSnapshot,
): void {
  if (!isCodevalancheSubscriptionQuotaExhaustedError(error)) return
  requestSnapshotByQuotaError.set(error as object, Object.freeze(structuredClone(request)))
}

export function readCodevalancheSubscriptionQuotaRequestSnapshot(
  error: unknown,
): CodevalancheSubscriptionQuotaRequestSnapshot | null {
  if (!isCodevalancheSubscriptionQuotaExhaustedError(error)) return null
  const snapshot = requestSnapshotByQuotaError.get(error as object)
  return snapshot ? structuredClone(snapshot) : null
}

export function isCodevalancheSubscriptionQuotaExhaustedError(
  error: unknown,
): error is CodevalancheSubscriptionQuotaExhaustedError {
  return error instanceof CodevalancheSubscriptionQuotaExhaustedError || Boolean(
    error && typeof error === "object" &&
    (error as { code?: unknown }).code === CODEVALANCHE_SUBSCRIPTION_QUOTA_ERROR_CODE &&
    isSubscriptionQuotaDetails((error as { quota?: unknown }).quota),
  )
}

export function unixSecondsToQuotaResetIso(value: number | null | undefined): string | null {
  if (!Number.isFinite(value) || Number(value) <= 0) return null
  const date = new Date(Math.floor(Number(value)) * 1_000)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function assertSubscriptionQuotaDetails(value: CodevalancheSubscriptionQuotaDetails): void {
  if (!isSubscriptionQuotaDetails(value)) throw new Error("codevalanche_subscription_quota_details_invalid")
}

function isSubscriptionQuotaDetails(value: unknown): value is CodevalancheSubscriptionQuotaDetails {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if ([record.provider, record.modelId, record.authRoute, record.observedAt]
    .some((entry) => typeof entry !== "string" || !entry.trim()) ||
    !Number.isFinite(Date.parse(String(record.observedAt))) ||
    (record.resetAt !== null && (typeof record.resetAt !== "string" || !Number.isFinite(Date.parse(record.resetAt)))) ||
    (record.rateLimitType !== null && typeof record.rateLimitType !== "string") ||
    typeof record.promptAccepted !== "boolean" || typeof record.partialOutput !== "boolean") return false
  if (record.exactContinuationHandle !== null) {
    const handle = record.exactContinuationHandle
    if (!handle || typeof handle !== "object" || Array.isArray(handle) ||
      typeof (handle as Record<string, unknown>).kind !== "string" ||
      typeof (handle as Record<string, unknown>).id !== "string") return false
  }
  if (record.continuity !== null) {
    const continuity = record.continuity
    if (!continuity || typeof continuity !== "object" || Array.isArray(continuity) ||
      typeof (continuity as Record<string, unknown>).kind !== "string" ||
      typeof (continuity as Record<string, unknown>).id !== "string") return false
  }
  return true
}

import { AsyncLocalStorage } from "node:async_hooks"

import {
  delayWithAbort,
  isAbortError,
  throwIfAborted,
  withAbortSignal,
} from "../abort.ts"
import { isCodevalancheSubscriptionQuotaExhaustedError } from "../subscriptionQuota.ts"
import {
  PROVIDER_FAILURE_CLASSES,
  type ProviderFailureClass,
} from "../modelRoutingDecisionVocabulary.ts"

// One declaration, shared with the zod enums that persist an attempt trail:
// a new failure class cannot exist for the runtime and not for the ledger.
export { PROVIDER_FAILURE_CLASSES, type ProviderFailureClass }

export type RetryDecision = {
  retry: boolean
  maxRetries: number
  delayMs: number
}

type ProviderPhysicalAttemptObserver = Readonly<{
  runAttempt<T>(input: {
    ordinal: number
    operation: () => Promise<T>
  }): Promise<T>
}>

const activePhysicalAttemptObserver = new AsyncLocalStorage<ProviderPhysicalAttemptObserver>()
const providerResultByError = new WeakMap<object, unknown>()

export function attachProviderResultToAttemptError(error: unknown, result: unknown) {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    providerResultByError.set(error as object, result)
  }
  return error
}

/** A provider may preserve an eligible failure class while refusing replacement. */
export function isProviderRetryExplicitlyDisabled(error: unknown): boolean {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") {
    return false
  }
  return (error as { readonly retryable?: unknown }).retryable === false
}

export function classifyProviderFailure(error: unknown): ProviderFailureClass {
  if (isAbortError(error)) return "aborted"
  if (isCodevalancheSubscriptionQuotaExhaustedError(error)) return "subscription_quota"
  const structuredFailureClass = error && typeof error === "object"
    ? (error as { failureClass?: unknown }).failureClass
    : null
  if (
    structuredFailureClass === "rate_limit" ||
    structuredFailureClass === "subscription_quota" ||
    structuredFailureClass === "schema_validation" ||
    structuredFailureClass === "network_timeout" ||
    structuredFailureClass === "provider_5xx" ||
    structuredFailureClass === "auth" ||
    structuredFailureClass === "cost_cap" ||
    structuredFailureClass === "aborted" ||
    structuredFailureClass === "unknown"
  ) {
    return structuredFailureClass
  }
  if (error instanceof SyntaxError) return "schema_validation"
  const structured = classifyStructuredProviderFailure(error)
  if (structured) return structured
  const message = error instanceof Error ? error.message : String(error)
  if (
    /\b401\b|(?:^|[^a-z0-9])(?:auth|authentication|unauthenticated|authorization|oauth2?)(?:[^a-z0-9]|$)|api key|unauthorized/i
      .test(message)
  ) return "auth"
  if (/cost cap|budget exceeded|quota exceeded/i.test(message)) return "cost_cap"
  if (/\b429\b|rate limit/i.test(message)) return "rate_limit"
  if (/schema|invalid value at|invalid json|did not match|unexpected token|not valid json|json parse|json\.parse|failed to parse json|parse json/i.test(message)) return "schema_validation"
  if (/timeout|timed out|network/i.test(message)) return "network_timeout"
  if (/\b5\d\d\b|server error/i.test(message)) return "provider_5xx"
  return "unknown"
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
])

/**
 * Defect 4 (3 Dec 2026): the HTTP status and the network error code a
 * provider SDK already attaches decide before any English sentence is read.
 * A 503 whose body mentions "auth" is a server error to retry, and a 429
 * saying "Too many requests" is a rate limit, whatever the wording.
 */
function classifyStructuredProviderFailure(error: unknown): ProviderFailureClass | null {
  if (!error || typeof error !== "object") return null
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; cause?: unknown }
  const status = typeof record.status === "number" ? record.status
    : typeof record.statusCode === "number" ? record.statusCode
      : null
  if (status !== null) {
    if (status === 401 || status === 403) return "auth"
    if (status === 429) return "rate_limit"
    if (status === 408) return "network_timeout"
    if (status >= 500 && status <= 599) return "provider_5xx"
  }
  for (const code of [record.code, (record.cause as { code?: unknown } | null | undefined)?.code]) {
    if (typeof code === "string" && NETWORK_ERROR_CODES.has(code.toUpperCase())) return "network_timeout"
  }
  return null
}

export function resolveRetryDecision(failureClass: ProviderFailureClass): RetryDecision {
  switch (failureClass) {
    case "aborted":
      return { retry: false, maxRetries: 0, delayMs: 0 }
    case "rate_limit":
      return { retry: true, maxRetries: 3, delayMs: 250 }
    case "subscription_quota":
      return { retry: false, maxRetries: 0, delayMs: 0 }
    case "schema_validation":
    case "network_timeout":
    case "provider_5xx":
      return { retry: true, maxRetries: 1, delayMs: 100 }
    case "auth":
    case "cost_cap":
    case "unknown":
      return { retry: false, maxRetries: 0, delayMs: 0 }
  }
}

export async function invokeWithRetry<T>(
  operation: () => Promise<T>,
  options: {
    signal?: AbortSignal | null
    waitForAbortCleanup?: boolean
    canRetry?: (input: {
      error: unknown
      failureClass: ProviderFailureClass
      attempt: number
    }) => boolean
  } = {},
): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      throwIfAborted(options.signal)
      const execute = async () => {
        const result = await (options.waitForAbortCleanup
          ? operation()
          : withAbortSignal(operation(), options.signal))
        throwIfAborted(options.signal)
        return result
      }
      const observer = activePhysicalAttemptObserver.getStore()
      return await (observer
        ? observer.runAttempt({ ordinal: attempt + 1, operation: execute })
        : execute())
    } catch (error) {
      const failureClass = classifyProviderFailure(error)
      const decision = resolveRetryDecision(failureClass)
      if (
        isProviderRetryExplicitlyDisabled(error) ||
        !decision.retry ||
        attempt >= decision.maxRetries ||
        options.canRetry?.({ error, failureClass, attempt }) === false
      ) {
        throw error
      }
      attempt += 1
      await delayWithAbort(decision.delayMs * attempt, options.signal)
    }
  }
}

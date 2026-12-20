import { Duration, Effect, Schedule } from "effect"
import type { CodevalancheDesktopFetchLike } from "./codevalancheDesktopLocalModelDiscoveryClient.ts"
import type {
  CodevalancheDesktopLocalAiInvocationRequest,
  CodevalancheDesktopLocalAiInvocationResult,
} from "./codevalancheDesktopLocalAiInvocation.ts"
import { resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl } from "./codevalancheDesktopManagedLocalEngineTrust.ts"
import {
  codevalancheDesktopLocalEngineHostOwnsProcess,
  resolveCodevalancheDesktopLocalEngineHealthUrl,
} from "./codevalancheDesktopLocalEngineStartupPolicy.ts"

const CODEVALANCHE_LOCAL_AI_RESTART_READY_TIMEOUT_MS = 30_000
const CODEVALANCHE_LOCAL_AI_RESTART_PING_TIMEOUT_MS = 1500
export const CODEVALANCHE_LOCAL_AI_MAX_RETRY_AFTER_MS = 10_000

export function shouldRetryCodevalancheDesktopLocalAiInvocationAfterEngineRestart(
  request: CodevalancheDesktopLocalAiInvocationRequest,
  result: CodevalancheDesktopLocalAiInvocationResult,
  attemptIndex: number,
  maxAttempts: number,
): boolean {
  if (!codevalancheDesktopLocalEngineHostOwnsProcess(request.provider)) return false
  if (attemptIndex + 1 >= maxAttempts) return false
  if (result.ok) return false
  return /must restart before unloading|native dispose is marked unsafe|timed out loading|timed out creating context|Local AI invocation error:\s*(terminated|fetch failed|other side closed|socket hang up)/i.test(result.error || "")
}

export function shouldRetryCodevalancheDesktopLocalAiInvocationAfterRetryAfter(
  request: CodevalancheDesktopLocalAiInvocationRequest,
  result: CodevalancheDesktopLocalAiInvocationResult,
  retryAfterMs: number | null,
  attemptIndex: number,
  maxAttempts: number,
): boolean {
  if (!codevalancheDesktopLocalEngineHostOwnsProcess(request.provider)) return false
  if (attemptIndex + 1 >= maxAttempts) return false
  if (result.ok) return false
  if (retryAfterMs === null) return false
  return /status:\s*503/i.test(result.error || "")
}

export async function waitForCodevalancheDesktopLocalAiEngineRestart(
  request: CodevalancheDesktopLocalAiInvocationRequest,
  fetchImpl: CodevalancheDesktopFetchLike,
  signal?: AbortSignal,
  ensureEngineStarted?: () => Promise<unknown>,
): Promise<boolean> {
  const baseUrl = request.baseUrl.replace(/\/+$/, "")
  if (signal?.aborted) return false
  let ensureAttempted = false
  const recovery = Effect.gen(function* () {
    if (yield* pingCodevalancheDesktopLocalAiEngineHealth(request.provider, baseUrl, fetchImpl)) return true
    if (
      ensureEngineStarted
      && !ensureAttempted
    ) {
      ensureAttempted = true
      // Native startup retains its owner; interruption only abandons this wait.
      yield* Effect.tryPromise({ try: () => ensureEngineStarted(), catch: () => false }).pipe(Effect.orElseSucceed(() => false))
      if (yield* pingCodevalancheDesktopLocalAiEngineHealth(request.provider, baseUrl, fetchImpl)) return true
    }
    return yield* Effect.fail(false)
  }).pipe(
    Effect.retry(Schedule.exponential(250).pipe(
      Schedule.modifyDelay(({ duration }) => Effect.succeed(Math.min(Duration.toMillis(duration), 2000))),
    )),
    Effect.timeout(CODEVALANCHE_LOCAL_AI_RESTART_READY_TIMEOUT_MS),
    Effect.orElseSucceed(() => false),
    Effect.scoped,
  )
  return Effect.runPromise(recovery, { signal }).catch(() => false)
}

export async function sleepCodevalancheDesktopLocalAiRetryAfterDelay(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  ms = Math.min(ms, CODEVALANCHE_LOCAL_AI_MAX_RETRY_AFTER_MS)
  if (ms <= 0) return true
  if (signal?.aborted) return false
  return await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort)
      resolve(true)
    }, ms)
    const abort = () => {
      clearTimeout(timeout)
      resolve(false)
    }
    signal?.addEventListener("abort", abort, { once: true })
  })
}

/**
 * Liveness probe for a self-managed engine. The ROUTE comes from the provider's
 * own declaration, never from a literal: the managed node-llama-cpp engine
 * answers `/api/health`, llama.cpp's server answers `/health`, and probing the
 * wrong one reads as "still dead" forever. A provider Codevalanche does not own
 * resolves no health URL and is reported unreachable rather than probed on a
 * guessed path.
 */
function pingCodevalancheDesktopLocalAiEngineHealth(
  providerId: string,
  baseUrl: string,
  fetchImpl: CodevalancheDesktopFetchLike,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const healthUrl = resolveCodevalancheDesktopLocalEngineHealthUrl(providerId, baseUrl)
    if (!healthUrl) return false
    const auth = yield* Effect.tryPromise({
      try: () => resolveCodevalancheManagedLocalEngineAuthHeadersForBaseUrl(baseUrl), catch: () => false,
    })
    if (!auth) return false
    const response = yield* Effect.tryPromise({
      try: (signal) => fetchImpl(healthUrl, { method: "GET", headers: auth, signal }), catch: () => false,
    })
    return response.ok
  }).pipe(Effect.timeout(CODEVALANCHE_LOCAL_AI_RESTART_PING_TIMEOUT_MS), Effect.orElseSucceed(() => false))
}

import assert from "node:assert/strict"
import test from "node:test"

import {
  classifyProviderFailure,
  invokeWithRetry,
  resolveRetryDecision,
} from "../lib/ai/providers/retryPolicy.ts"
import { createProvider } from "../lib/ai/providers/baseProvider.ts"
import { CodevalancheSubscriptionQuotaExhaustedError } from "../lib/ai/subscriptionQuota.ts"
import { createTextModelProviderResponseError } from "../lib/ai/textModelProviderError.ts"

test("provider failure classes map to explicit retry decisions", () => {
  assert.equal(classifyProviderFailure(new Error("429 rate limit exceeded")), "rate_limit")
  assert.equal(classifyProviderFailure(new Error("401 unauthorized api key")), "auth")
  assert.equal(classifyProviderFailure(new Error("schema validation failed")), "schema_validation")
  assert.equal(classifyProviderFailure(new SyntaxError("Unexpected token 'H', \"Here is\" is not valid JSON")), "schema_validation")
  assert.equal(classifyProviderFailure(new Error("Unexpected token 'H', \"Here is\" is not valid JSON")), "schema_validation")
  assert.equal(classifyProviderFailure(new Error("network timeout")), "network_timeout")
  assert.equal(classifyProviderFailure(new Error("500 server error")), "provider_5xx")
  assert.equal(classifyProviderFailure(new Error("cost cap exceeded")), "cost_cap")
  const quota = new CodevalancheSubscriptionQuotaExhaustedError({
    provider: "anthropic-cli", modelId: "claude:sonnet", authRoute: "claude_subscription",
    resetAt: "2026-07-14T20:00:00.000Z", rateLimitType: "five_hour",
    observedAt: "2026-07-14T15:00:00.000Z", promptAccepted: false, partialOutput: false,
    exactContinuationHandle: null, continuity: null,
  })
  assert.equal(classifyProviderFailure(quota), "subscription_quota")

  assert.deepEqual(resolveRetryDecision("rate_limit"), { retry: true, maxRetries: 3, delayMs: 250 })
  assert.deepEqual(resolveRetryDecision("auth"), { retry: false, maxRetries: 0, delayMs: 0 })
  assert.deepEqual(resolveRetryDecision("cost_cap"), { retry: false, maxRetries: 0, delayMs: 0 })
  assert.deepEqual(resolveRetryDecision("subscription_quota"), { retry: false, maxRetries: 0, delayMs: 0 })
})

test("subscription quota is never hidden by fixed-delay physical retries", async () => {
  let attempts = 0
  const quota = new CodevalancheSubscriptionQuotaExhaustedError({
    provider: "anthropic-cli", modelId: "claude:sonnet", authRoute: "claude_subscription",
    resetAt: "2026-07-14T20:00:00.000Z", rateLimitType: "five_hour",
    observedAt: "2026-07-14T15:00:00.000Z", promptAccepted: false, partialOutput: false,
    exactContinuationHandle: null, continuity: null,
  })
  await assert.rejects(invokeWithRetry(async () => { attempts += 1; throw quota }), (error) => error === quota)
  assert.equal(attempts, 1)
})

test("invokeWithRetry retries retryable failures and stops on permanent failures", async () => {
  let attempts = 0
  const result = await invokeWithRetry(async () => {
    attempts += 1
    if (attempts === 1) {
      throw new Error("schema validation failed")
    }
    return "ok"
  })

  assert.equal(result, "ok")
  assert.equal(attempts, 2)

  let authAttempts = 0
  await assert.rejects(
    () => invokeWithRetry(async () => {
      authAttempts += 1
      throw new Error("401 unauthorized")
    }),
    /401 unauthorized/,
  )
  assert.equal(authAttempts, 1)
})

test("Stop during a failed retryable attempt neither retries nor leaks its abandoned rejection", async () => {
  const controller = new AbortController()
  let attempts = 0
  await assert.rejects(invokeWithRetry(() => {
    attempts++
    const pending = Promise.reject(new Error("429 retryable but abandoned"))
    controller.abort()
    return pending
  }, { signal: controller.signal }), { name: "AbortError" })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(attempts, 1)
})

test("registry-equivalent providers honor a structured terminal retry signal", async () => {
  let attempts = 0
  const terminal = Object.assign(new Error("request timed out"), {
    failureClass: "network_timeout" as const,
    retryable: false,
  })
  const provider = createProvider("openai", async () => {
    attempts += 1
    throw terminal
  })

  await assert.rejects(
    provider.invokeText({
      modelId: "openai:test",
      prompt: "do not replace a terminal structured failure",
    }),
    (error: unknown) => error === terminal,
  )
  assert.equal(attempts, 1)
})

test("structured malformed and empty provider responses retain identity across one bounded retry", async () => {
  for (const causeCode of ["malformed_json", "empty_response"] as const) {
    let attempts = 0
    const provider = createProvider("openai", async () => {
      attempts += 1
      throw createTextModelProviderResponseError("openai", causeCode)
    })

    await assert.rejects(
      provider.invokeText({
        modelId: "openai:test",
        prompt: "preserve structured response failure",
      }),
      (error: unknown) => {
        const failure = error as Error & {
          providerId?: unknown
          failureClass?: unknown
          causeCode?: unknown
        }
        assert.equal(failure.providerId, "openai")
        assert.equal(failure.failureClass, "schema_validation")
        assert.equal(failure.causeCode, causeCode)
        return true
      },
    )
    assert.equal(attempts, 2)
  }
})

test("invokeWithRetry never replaces an attempt after output is committed", async () => {
  let attempts = 0
  let outputCommitted = false
  await assert.rejects(
    invokeWithRetry(async () => {
      attempts += 1
      outputCommitted = true
      throw new Error("provider request failed with status 503")
    }, {
      canRetry: () => !outputCommitted,
    }),
    /503/,
  )
  assert.equal(attempts, 1)
})

test("provider wrapper commits before delivering a native delta and blocks its own retry", async () => {
  let attempts = 0
  const visible: string[] = []
  const provider = createProvider("openai", async (options) => {
    attempts += 1
    options.onTextDelta?.("visible")
    throw new Error("provider request failed with status 503")
  })

  await assert.rejects(
    provider.invokeText({
      modelId: "openai:test",
      prompt: "hello",
      onTextDelta: (delta) => visible.push(delta),
    }),
    /503/,
  )
  assert.equal(attempts, 1)
  assert.deepEqual(visible, ["visible"])
})

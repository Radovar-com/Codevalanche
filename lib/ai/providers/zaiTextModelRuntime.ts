import type { SupportedAiProvider } from "../textModelProviderIds.ts"
import { assertCodevalancheConnectionRunCredentialsCurrent, readCodevalancheConnectionRunCredential } from "../../desktop/codevalancheConnectionsRunCredentials.ts"
import { runTextModelWithConnectionCredentials } from "./connectionHttpCredentials.ts"
import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModels.ts"
import {
  createTextModelProviderResponseError,
  isTextModelProviderError,
} from "../textModelProviderError.ts"
import { isTextModelPartialOutputError } from "../textModelPartialOutputError.ts"
import { parseCodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityRegistry.ts"
import {
  invokeAnthropic,
  type AnthropicRuntimeDependencies,
  type AnthropicTransportConfig,
} from "./anthropicRuntime.ts"
import type { ProviderFailureClass } from "./retryPolicy.ts"
import {
  buildCodevalancheZaiReasoningBody,
  resolveCodevalancheZaiByokBodyMaxTokens,
} from "./zaiModelReasoningContract.ts"
import { invokeCodevalancheZCodeSubscriptionTextModel } from "./zcodeSubscriptionRuntime.ts"
import {
  createCodevalancheOutboundFetch,
  CodevalancheOutboundHttpError,
} from "../../runtime/codevalancheOutboundHttpClient.ts"

/**
 * The Z.ai API exposes an Anthropic-shape endpoint at /api/anthropic. We reuse
 * the shared Anthropic runtime (body building, response/usage parsing) and only
 * swap the transport (URL + Bearer auth) and the usage provider so cost is
 * attributed to Z.ai, not Anthropic. This keeps the two providers from drifting.
 */
const ZAI_PROVIDER_ID = "zai"
const ZAI_PLAN_PROVIDER_ID = "zai-plan"

const ZAI_MESSAGES_API_URL = "https://api.z.ai/api/anthropic/v1/messages"
const ZAI_PREFIX = "zai:"
const ZAI_PLAN_PREFIX = "zai-plan:"
const zaiOutboundFetch = createCodevalancheOutboundFetch("remote_api")

/**
 * Strips the Z.ai model-id prefix. The shared stripProviderPrefix only knows
 * the historical providers (it learns zai:/zai-plan: in SLICE 3), so this slice
 * carries its own stripper to stay self-contained and testable. It must run
 * BEFORE invokeAnthropic, because the shared body builder only strips
 * "anthropic:" and would otherwise send model="zai:glm-5.2" (B1).
 */
function stripZaiPrefix(modelId: string): string {
  const trimmed = modelId.trim()
  const lower = trimmed.toLowerCase()
  if (lower.startsWith(ZAI_PLAN_PREFIX)) {
    return trimmed.slice(ZAI_PLAN_PREFIX.length)
  }
  if (lower.startsWith(ZAI_PREFIX)) {
    return trimmed.slice(ZAI_PREFIX.length)
  }
  return trimmed
}

function isZaiPlanModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith(ZAI_PLAN_PREFIX)
}

function isZaiModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith(ZAI_PREFIX)
}

/**
 * Resolves only the metered Z.ai API credential. Coding Plan subscription is
 * owned by the installed ZCode protocol runtime and never crosses this seam.
 */
function resolveZaiCredential(modelId: string): {
  credential: string
  providerId: SupportedAiProvider
} {
  if (isZaiPlanModel(modelId)) {
    throw new Error("zai_plan_subscription_must_use_zcode_protocol")
  }

  if (isZaiModel(modelId)) {
    const apiKey = readCodevalancheConnectionRunCredential("zai")
    if (!apiKey) {
      throw new Error("zai_api_key_missing: ZAI_API_KEY is missing. Add a Z.ai API key in Desktop settings.")
    }
    return { credential: apiKey, providerId: ZAI_PROVIDER_ID }
  }

  // A Z.ai runtime should only be reached for zai:/zai-plan: models; if we ever
  // get here, surface a clear error rather than silently calling Anthropic.
  throw new Error(`zai_request_failed: unsupported model id "${modelId}" for Z.ai runtime.`)
}

/**
 * Public Z.ai failures carry only bounded status/classification evidence.
 * Provider payloads, credentials, endpoints, and raw transport causes stay out.
 */
type ZaiTextModelRuntimeErrorCode =
  | "zai_not_signed_in"
  | "zai_quota_unavailable"
  | "zai_request_too_large"
  | "zai_context_exceeded"
  | "zai_content_sensitive"
  | "zai_network_error"
  | "zai_request_failed"

export class ZaiTextModelRuntimeError extends Error {
  readonly code: ZaiTextModelRuntimeErrorCode
  readonly status: number | null
  readonly failureClass: ProviderFailureClass
  readonly retryable: boolean

  constructor(
    code: ZaiTextModelRuntimeErrorCode,
    detail: string,
    evidence: {
      status?: number | null
      failureClass?: ProviderFailureClass
      retryable?: boolean
    } = {},
  ) {
    super(`${code}: ${detail}`)
    this.name = "ZaiTextModelRuntimeError"
    this.code = code
    this.status = evidence.status ?? null
    this.failureClass = evidence.failureClass ?? "unknown"
    this.retryable = evidence.retryable ?? false
  }
}

/**
 * Normalizes the shared Anthropic-shaped response into Codevalanche-coded Z.ai
 * evidence. Response text may be inspected for a closed semantic code, but is
 * never copied into the returned public error.
 */
function normalizeZaiError(
  error: unknown,
  signal?: AbortSignal | null,
): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError")
  }
  if (error instanceof Error) {
    if (error.name === "AbortError") {
      return error
    }
    if (isTextModelPartialOutputError(error)) return error
    if (isTextModelProviderError(error)) {
      if (
        error.causeCode === "malformed_json"
        || error.causeCode === "empty_response"
      ) {
        return createTextModelProviderResponseError(
          error.providerId,
          error.causeCode,
          { cause: error, retryable: false },
        )
      }
      return error
    }
    if (error instanceof CodevalancheOutboundHttpError) {
      if (error.code === "request_body_too_large") {
        return new ZaiTextModelRuntimeError(
          "zai_request_too_large",
          "Z.ai request body exceeds Codevalanche's remote API limit.",
          { failureClass: "schema_validation", retryable: false },
        )
      }
      const failureClass = isZaiNetworkTimeout(error) ? "network_timeout" : "unknown"
      return new ZaiTextModelRuntimeError(
        failureClass === "network_timeout" ? "zai_network_error" : "zai_request_failed",
        failureClass === "network_timeout"
          ? "Z.ai transport exceeded a bounded remote phase."
          : "Z.ai transport was refused before completion.",
        { failureClass, retryable: false },
      )
    }
    const message = error.message
    const statusMatch = message.match(/status (\d+):\s*([\s\S]*)$/)
    const status = statusMatch ? Number(statusMatch[1]) : NaN
    const body = statusMatch ? statusMatch[2] : message

    if (status === 401 || status === 403) {
      return new ZaiTextModelRuntimeError(
        "zai_not_signed_in",
        "Z.ai rejected the API credential.",
        { status, failureClass: "auth", retryable: false },
      )
    }
    if (status === 429 || body.toLowerCase().includes("quota")) {
      return new ZaiTextModelRuntimeError(
        "zai_quota_unavailable",
        "Z.ai quota is currently unavailable.",
        { status: Number.isFinite(status) ? status : null, failureClass: "rate_limit", retryable: false },
      )
    }
    if (body.includes("model_context_window_exceeded")) {
      return new ZaiTextModelRuntimeError(
        "zai_context_exceeded",
        "Z.ai rejected the request context length.",
        { status: Number.isFinite(status) ? status : null },
      )
    }
    if (body.includes("sensitive")) {
      return new ZaiTextModelRuntimeError(
        "zai_content_sensitive",
        "Z.ai rejected the request content.",
        { status: Number.isFinite(status) ? status : null },
      )
    }
    if (body.includes("network_error")) {
      return new ZaiTextModelRuntimeError(
        "zai_network_error",
        "Z.ai transport failed before completion.",
        { status: Number.isFinite(status) ? status : null, failureClass: "network_timeout", retryable: false },
      )
    }
    const failureClass = status >= 500 && status <= 599 ? "provider_5xx" : "unknown"
    return new ZaiTextModelRuntimeError(
      "zai_request_failed",
      "Z.ai request failed.",
      {
        status: Number.isFinite(status) ? status : null,
        failureClass,
        retryable: false,
      },
    )
  }
  return new ZaiTextModelRuntimeError("zai_request_failed", "Z.ai request failed.")
}

function isZaiNetworkTimeout(error: CodevalancheOutboundHttpError): boolean {
  return error.code === "dns_resolution_failed"
    || error.code === "dns_timeout"
    || error.code === "queue_full"
    || error.code === "queue_timeout"
    || error.code === "response_headers_timeout"
    || error.code === "response_body_idle_timeout"
    || error.code === "response_total_timeout"
    || error.code === "transport_failed"
}

export async function invokeZaiTextModel(
  options: TextModelInvocationOptions,
  dependencies: {
    readonly invokeZCodeSubscription?: (
      input: TextModelInvocationOptions,
    ) => Promise<TextModelInvocationResult>
    readonly outboundFetch?: AnthropicRuntimeDependencies["outboundFetch"]
  } = {},
): Promise<TextModelInvocationResult> {
  return isZaiPlanModel(options.modelId)
    ? invokeZaiInConnection(options, dependencies)
    : runTextModelWithConnectionCredentials("zai", options, (signal) => invokeZaiInConnection({ ...options, signal }, dependencies))
}

async function invokeZaiInConnection(
  options: TextModelInvocationOptions,
  dependencies: NonNullable<Parameters<typeof invokeZaiTextModel>[1]>,
): Promise<TextModelInvocationResult> {
  const requestedProviderId = isZaiPlanModel(options.modelId) ? ZAI_PLAN_PROVIDER_ID : ZAI_PROVIDER_ID
  // Validate before credential lookup and before fetch. An unsupported model or
  // effort must not silently inherit a server default or consume quota.
  const reasoningBody = buildCodevalancheZaiReasoningBody({
    modelId: options.modelId,
    providerId: requestedProviderId,
    reasoningEffort: options.reasoningEffort,
    maxOutputTokens: options.maxOutputTokens,
  })
  if (requestedProviderId === ZAI_PLAN_PROVIDER_ID) {
    return (dependencies.invokeZCodeSubscription ?? invokeCodevalancheZCodeSubscriptionTextModel)(options)
  }
  const nativeBodyMaxTokens = resolveCodevalancheZaiByokBodyMaxTokens({
    modelId: options.modelId,
    requestedMaxOutputTokens: options.maxOutputTokens,
  })
  const { credential, providerId } = resolveZaiCredential(options.modelId)
  const transport: AnthropicTransportConfig = {
    baseUrl: ZAI_MESSAGES_API_URL,
    apiKey: credential,
    authStyle: "bearer",
    usageProvider: providerId,
    usageModelId: options.modelId,
    requestDefaults: { maxOutputTokens: nativeBodyMaxTokens },
    // Token counts come from the capability kernel's usage door, not from the
    // shared runtime's inline reader. An unparseable or usage-less payload
    // yields "absent", which stays UNKNOWN downstream instead of collapsing
    // to zero, and the documented Anthropic-shape cache buckets are surfaced
    // instead of dropped on the floor.
    readReportedUsage: (payload) =>
      parseCodevalancheProviderReportedUsage(providerId, {
        modelId: options.modelId,
        payload,
      }),
  }

  // Strip the Z.ai prefix BEFORE delegating: the shared body builder only strips
  // "anthropic:", so passing the raw id would send model="zai:glm-5.2" (B1).
  const zaiOptions: TextModelInvocationOptions = {
    ...options,
    modelId: stripZaiPrefix(options.modelId),
    maxOutputTokens: options.maxOutputTokens,
  }

  // Forward the exact model-specific Anthropic-shape effort/thinking fields.
  try {
    return await invokeAnthropic(zaiOptions, transport, reasoningBody, {
      outboundFetch: dependencies.outboundFetch ?? zaiOutboundFetch,
    })
  } catch (error) {
    if (!isTextModelPartialOutputError(error)) assertCodevalancheConnectionRunCredentialsCurrent()
    throw normalizeZaiError(error, options.signal)
  }
}

import {
  resolveCurrentAuditRequestId,
} from "../observability/auditEvents.ts"
import { emitAiUsage } from "../observability/aiUsage.ts"
import { createLogger } from "../observability/logger.ts"
import { getProvider, resolveProviderIdForModel } from "./providers/registry.ts"
import { isLocalAiTextModelId, isLocalAiTextProviderId } from "./localTextModelRuntime.ts"
import { resolveDefaultCodevalancheModelId } from "./codevalancheModelPolicy.ts"
import { resolveTextModelCapabilityProfile } from "./providers/capabilities.ts"
import type { SupportedAiProvider } from "./textModelProviderIds.ts"
import { assertCodevalancheDesktopSecretAuthorityCurrent } from "./codevalancheDesktopSecretAuthority.ts"
import { resolveCurrentAiUsageActor } from "./textModelAudit.ts"
import { validateTextModelInvocation } from "./textModelInvocationValidation.ts"
import { resolveCodevalancheAiBillingMode } from "./modelBillingMode.ts"
import {
  attachCodevalancheSubscriptionQuotaRequestSnapshot,
  isCodevalancheSubscriptionQuotaExhaustedError,
} from "./subscriptionQuota.ts"
import type { TextModelInvocationOptions, TextModelInvocationResult } from "./textModelTypes.ts"
import { withCodevalancheConnectionRunCredentials } from "../desktop/codevalancheConnectionsRunCredentials.ts"

export { stripProviderPrefix } from "./textModelProviderIds.ts"
export type { SupportedAiProvider } from "./textModelProviderIds.ts"
export type {
  TextModelInputPart,
  TextModelInvocationOptions,
  TextModelInvocationResult,
  TextModelReasoningEffort,
  TextModelUsage,
} from "./textModelTypes.ts"

const textModelLogger = createLogger("ai.textModels")

// Local providers are first-class: they resolve through the same registry,
// but their runtime must be installed at the composition root
// (see localTextModelRuntime.ts).
export function getProviderForModel(modelId: string): SupportedAiProvider {
  return resolveProviderIdForModel(modelId)
}

export function supportsTextModelMultipartInput(modelId: string): boolean {
  // NATIVE multipart: whether the provider's wire itself carries image/document
  // parts. The capability profile is the single source of that truth, and it
  // stays honest — a text-only local wire must never claim it.
  return resolveTextModelCapabilityProfile(modelId).nativeMultipartInput
}

/**
 * Whether a model can RECEIVE attachments at all — the question the agent loop
 * actually needs to answer before it refuses a run.
 *
 * LM-F parity: a text-only wire is not the same as "cannot read the user's
 * files". Local providers flatten attachments at their invocation seam
 * (decodable documents inlined verbatim, undecodable ones named with their
 * type and size), which is exactly how a CLI harness hands a file to a local
 * model. Refusing the whole run instead would be a Codevalanche-imposed barrier on
 * top of a transport detail. What remains genuinely technical — pixels for a
 * text-only GGUF — is reported to the model as a named, unread attachment
 * rather than silently dropped.
 */
export function supportsTextModelAttachmentIntake(modelId: string): boolean {
  return resolveTextModelCapabilityProfile(modelId).nativeMultipartInput
    || isLocalAiTextModelId(modelId)
}

export function resolveDefaultModelId() {
  return resolveDefaultCodevalancheModelId()
}

export async function invokeTextModelWithUsage(
  options: TextModelInvocationOptions,
): Promise<TextModelInvocationResult> {
  const provider = validateTextModelInvocation(options)
  return withCodevalancheConnectionRunCredentials({ providerId: provider, connectionId: options.connectionId }, () =>
    invokeTextModelWithUsageInConnection(options, provider))
}

async function invokeTextModelWithUsageInConnection(
  options: TextModelInvocationOptions,
  provider: SupportedAiProvider,
): Promise<TextModelInvocationResult> {
  const billingMode = resolveCodevalancheAiBillingMode(options)
  const authoritativeOptions = options.billingMode === billingMode
    ? options
    : { ...options, billingMode }
  if (!isLocalAiTextProviderId(provider)) {
    // The check lives at the final common invocation seam, not only in the
    // picker/router. A secret mutation rotates the Desktop epoch before trying
    // to stop the old sidecar, so even a process that refuses to exit cannot
    // issue a new cloud request with revoked credentials.
    assertCodevalancheDesktopSecretAuthorityCurrent(process.env)
  }
  const startedAt = Date.now()
  textModelLogger.info(
    {
      provider,
      modelId: options.modelId,
      responseFormat: options.responseFormat || "text",
      reasoningEffort: options.reasoningEffort,
      maxOutputTokensPresent: typeof options.maxOutputTokens === "number",
    },
    "Text model invocation started.",
  )

  try {
    const result = await getProvider(provider).invokeText(authoritativeOptions)
    const latencyMs = Date.now() - startedAt
    emitAiUsage({
      model: options.modelId,
      provider,
      tokensIn: result.usage.inputTokens ?? 0,
      tokensOut: result.usage.outputTokens ?? 0,
      latencyMs,
      actor: resolveCurrentAiUsageActor(),
      requestId: resolveCurrentAuditRequestId(),
      outcome: "success",
    })
    textModelLogger.info(
      {
        provider,
        modelId: options.modelId,
        latencyMs,
        usageSource: result.usage.source,
        totalTokens: result.usage.totalTokens,
      },
      "Text model invocation completed.",
    )
    return result
  } catch (error) {
    if (isCodevalancheSubscriptionQuotaExhaustedError(error)) {
      attachCodevalancheSubscriptionQuotaRequestSnapshot(error, {
        modelId: authoritativeOptions.modelId,
        prompt: authoritativeOptions.prompt,
        systemInstruction: authoritativeOptions.systemInstruction ?? null,
        responseFormat: authoritativeOptions.responseFormat ?? "text",
        jsonSchema: authoritativeOptions.jsonSchema ?? null,
        reasoningEffort: authoritativeOptions.reasoningEffort ?? null,
        temperature: authoritativeOptions.temperature ?? null,
        maxOutputTokens: authoritativeOptions.maxOutputTokens ?? null,
      })
    }
    const latencyMs = Date.now() - startedAt
    emitAiUsage({
      model: options.modelId,
      provider,
      tokensIn: 0,
      tokensOut: 0,
      latencyMs,
      actor: resolveCurrentAiUsageActor(),
      requestId: resolveCurrentAuditRequestId(),
      outcome: "failure",
    })
    textModelLogger.error(
      {
        err: error,
        provider,
        modelId: options.modelId,
        latencyMs,
      },
      "Text model invocation failed.",
    )
    throw error
  }
}

export async function invokeTextModel(options: TextModelInvocationOptions) {
  const result = await invokeTextModelWithUsage(options)
  return result.text
}

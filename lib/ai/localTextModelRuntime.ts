/**
 * Local text-model runtime — the lib/ai seam that lets local models
 * (Codevalanche's managed engine via creator-local, LM Studio, OpenAI-compatible
 * endpoints) run through the SAME provider registry and invocation path as
 * cloud models. Codevalanche never requires any external AI app: creator-local is
 * served by the built-in node-llama-cpp engine.
 *
 * lib/ai stays free of lib/desktop imports: the actual HTTP client, settings
 * resolution, and endpoint discovery live in the desktop layer, which
 * installs an invoker here at the composition root (the agent-loop API
 * route / Electron server boot). Until an invoker is installed, invoking a
 * local model fails loudly with a clear reason — never a silent fallback.
 *
 * JSON-mode normalization happens here: local models cannot be trusted to
 * emit raw JSON, so when the caller asked for `responseFormat: "json"` the
 * output runs through the local JSON extractor before the agent loop's
 * schema validation sees it. Extraction never fabricates structure; unusable
 * output still fails schema validation and its bounded retry contract.
 */

import type {
  TextModelInvocationOptions,
  TextModelInvocationResult,
  TextModelUsage,
} from "./textModels.ts"
import { assertTextModelInvocationSelection } from "./textModelInvocationValidation.ts"
import { classifyCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"
import { extractJsonCandidateFromLocalModelText } from "./localJsonExtraction.ts"
import { buildTextModelUsage } from "./textModelUsage.ts"

export const LOCAL_AI_TEXT_PROVIDER_IDS = [
  "creator-local",
  "lmstudio",
  "openai-compatible-local",
] as const

export type LocalAiTextProviderId = (typeof LOCAL_AI_TEXT_PROVIDER_IDS)[number]

export function isLocalAiTextProviderId(value: string): value is LocalAiTextProviderId {
  return (LOCAL_AI_TEXT_PROVIDER_IDS as readonly string[]).includes(value)
}

export function resolveLocalAiTextProviderId(modelId: string): LocalAiTextProviderId | null {
  // Only a fully-qualified id may select a local runtime: a bare word names no
  // provider and an empty model is invalid, so neither claims local execution.
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && isLocalAiTextProviderId(selection.driverId)
    ? selection.driverId
    : null
}

export function isLocalAiTextModelId(modelId: string): boolean {
  return resolveLocalAiTextProviderId(modelId) !== null
}

export type LocalTextModelInvocation = TextModelInvocationOptions & {
  provider: LocalAiTextProviderId
}

export type LocalTextModelInvoker = (
  invocation: LocalTextModelInvocation,
) => Promise<TextModelInvocationResult>

let installedInvoker: LocalTextModelInvoker | null = null

/** Installed once at the composition root; idempotent re-install is fine. */
export function installLocalTextModelInvoker(invoker: LocalTextModelInvoker) {
  installedInvoker = invoker
}

export function isLocalTextModelRuntimeInstalled(): boolean {
  return installedInvoker !== null
}

export function resetLocalTextModelRuntimeForTests() {
  installedInvoker = null
}

/**
 * Native invoker used by the provider registry entries. Same contract as the
 * cloud native invokers, so `createProvider` wraps it with the shared retry
 * policy and the usage ledger sees an ordinary provider result.
 */
export async function invokeLocalNativeTextModel(
  options: TextModelInvocationOptions,
): Promise<TextModelInvocationResult> {
  const provider = resolveLocalAiTextProviderId(options.modelId)
  if (!provider) {
    throw new Error(`Model id "${options.modelId}" is not a local AI model id.`)
  }
  assertTextModelInvocationSelection(options, provider)
  const invoker = installedInvoker
  if (!invoker) {
    throw new Error(
      "Local AI runtime is not installed in this server process, so local models cannot run the agent loop here. Select a cloud model or restart Codevalanche.",
    )
  }
  const result = await invoker({ ...options, provider })
  if (!result.text.trim()) {
    throw new Error(`Local model ${options.modelId} returned an empty response.`)
  }
  const errorEnvelope = parseLocalModelErrorEnvelope(result.text)
  if (errorEnvelope) {
    throw new Error(`Local model ${options.modelId} failed: ${errorEnvelope}`)
  }
  if (options.responseFormat === "json") {
    return { ...result, text: extractJsonCandidateFromLocalModelText(result.text) }
  }
  return result
}

/**
 * Usage record for a local invocation.
 *
 * The token side goes through `buildTextModelUsage` like every provider, with
 * inclusive accounting stated explicitly. These
 *    endpoints speak OpenAI's wire, so a cache bucket (when a family ever
 *    reports one) sits INSIDE the reported input and must never be added to it.
 *    `localOpenAiCompatibleCapabilitySpi.ts` already documents this as the
 *    reading that governs the family; until this call existed, that was a claim
 *    no code backed, because `buildTextModelUsage` was never reached.
 *
 * RULE 4 IS NO LONGER JUDGED HERE. This seam used to call
 * `judgeReportedTotalTokens` itself and patch the builder's output, which made
 * `creator-local` the ONE family in the repo that refused a self-contradicting
 * total while every other family let `normalizeTextModelCacheAccounting`
 * quietly replace it with the derived sum. Two opposite answers to one
 * question is not a policy, so the verdict moved into the shared accounting
 * contract and now governs every family through one implementation.
 *
 * The upstream half of that gap is closed too. `parseCodevalancheLocalReportedUsage`
 * used to apply rule 4 inside the parser and publish `totalTokens: null` for a
 * refuted total, which arrived here indistinguishable from "the engine reported
 * no total at all" — so the builder re-derived input + output and republished
 * the refused sum. The parser now hands the reported total over verbatim and
 * the kernel carries the verdict on
 * `CodevalancheProviderReportedUsage.reportedTotalTokensStatus`, so "unreported" and
 * "refused" no longer collapse onto the same null.
 */
export function buildLocalTextModelUsage(input: {
  provider: LocalAiTextProviderId
  modelId: string
  providerRequestId?: string | null
  inputTokens?: number | null
  outputTokens?: number | null
  totalTokens?: number | null
  cacheReadInputTokens?: number | null
  cacheCreationInputTokens?: number | null
  reasoningOutputTokens?: number | null
}): TextModelUsage {
  const accounted = buildTextModelUsage({
    provider: input.provider,
    modelId: input.modelId,
    providerRequestId: input.providerRequestId,
    inputTokens: input.inputTokens ?? null,
    outputTokens: input.outputTokens ?? null,
    // The reported total is handed over VERBATIM. Judging it here — as this
    // seam used to, alone in the repo — is what made local the one family that
    // refused while every other family quietly corrected. The verdict now
    // belongs to the shared contract and is applied for every family inside
    // `normalizeTextModelCacheAccounting`, so pre-blanking it here would only
    // hide the contradiction from the seam that is supposed to judge it.
    totalTokens: input.totalTokens ?? null,
    cacheReadInputTokens: input.cacheReadInputTokens,
    cacheCreationInputTokens: input.cacheCreationInputTokens,
    reasoningOutputTokens: input.reasoningOutputTokens,
    cacheAccounting: "inclusive",
  })
  return accounted
}

function parseLocalModelErrorEnvelope(text: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(extractJsonCandidateFromLocalModelText(text))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const error = record.error
  if (typeof error === "string" && error.trim()) {
    return sanitizeLocalModelErrorMessage(error)
  }
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const errorRecord = error as Record<string, unknown>
    const type = typeof errorRecord.type === "string" ? errorRecord.type.trim() : ""
    const message = typeof errorRecord.message === "string"
      ? normalizeNestedLocalModelErrorMessage(errorRecord.message)
      : ""
    if (type || message) {
      return sanitizeLocalModelErrorMessage([type, message].filter(Boolean).join(": "))
    }
  }
  const message = typeof record.message === "string" ? normalizeNestedLocalModelErrorMessage(record.message) : ""
  return message ? sanitizeLocalModelErrorMessage(message) : null
}

function normalizeNestedLocalModelErrorMessage(message: string): string {
  const trimmed = message.trim()
  if (!trimmed.startsWith("{")) return trimmed
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (typeof record.message === "string" && record.message.trim()) {
        return record.message.trim()
      }
      if (typeof record.error === "string" && record.error.trim()) {
        return record.error.trim()
      }
    }
  } catch {
    // Keep the original provider message when nested JSON is malformed.
  }
  return trimmed
}

function sanitizeLocalModelErrorMessage(message: string): string {
  return message
    .replace(/(["']?(?:apiKey|authorization|password|secret|signature|token)["']?\s*[:=]\s*)["'][^"']+["']/gi, "$1[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, "sk-[redacted]")
    .replace(/\bapi[_-]?key=([A-Za-z0-9._-]+)/gi, "api_key=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220)
}

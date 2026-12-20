import { createHash } from "node:crypto"

import type { TextModelInvocationOptions } from "../textModels.ts"
import type { SupportedAiProvider } from "../textModelProviderIds.ts"

export type ProviderContinuationInvocationFingerprint = Readonly<{
  modelId: string
  /** Opaque binding only; absent legacy fingerprints retain their old shape. */
  connectionId?: string
  reasoningEffort: string | null
  systemInstructionHash: string
  responseContractHash: string
}>

export type ProviderContinuationOpaqueReference = Readonly<{
  version: "codevalanche-provider-continuation-ref/v1"
  providerId: SupportedAiProvider
  opaqueHandle: Readonly<{ token: string; locator: string }>
}>

export function sanitizeProviderContinuationReason(reason: string) {
  const normalized = reason.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 64)
  return normalized || "continuation_failure"
}

export function buildProviderContinuationInvocationFingerprint(
  invocation: Pick<TextModelInvocationOptions,
    "modelId" | "connectionId" | "reasoningEffort" | "systemInstruction" | "responseFormat" | "jsonSchema">,
): ProviderContinuationInvocationFingerprint {
  return Object.freeze({
    modelId: invocation.modelId,
    ...(invocation.connectionId === undefined ? {} : { connectionId: invocation.connectionId }),
    reasoningEffort: invocation.reasoningEffort ?? null,
    systemInstructionHash: sha256(invocation.systemInstruction ?? ""),
    responseContractHash: sha256(stableJson({
      responseFormat: invocation.responseFormat ?? "text",
      jsonSchema: invocation.jsonSchema ?? null,
    })),
  })
}

export function isPlainTextProviderContinuationInvocation(
  invocation: Pick<TextModelInvocationOptions, "responseFormat" | "jsonSchema">,
) {
  return (invocation.responseFormat === undefined || invocation.responseFormat === "text") &&
    invocation.jsonSchema === undefined
}

export function digestProviderContinuationResult(result: unknown): string | null {
  try {
    if (!result || typeof result !== "object") return null
    return digestNormalizedProviderContinuationText((result as { text?: unknown }).text)
  } catch {
    return null
  }
}

function digestNormalizedProviderContinuationText(text: unknown): string | null {
  if (typeof text !== "string") return null
  try {
    const normalized = text.replace(/\r\n?/g, "\n").normalize("NFC").trim()
    return normalized ? sha256(normalized) : null
  } catch {
    return null
  }
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
    .join(",")}}`
}

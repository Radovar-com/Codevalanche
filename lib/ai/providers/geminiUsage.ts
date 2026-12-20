import type { CodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityKernel.ts"
import { parseCodevalancheProviderReportedUsage } from "../codevalancheProviderCapabilityRegistry.ts"
import { GEMINI_CAPABILITY_SPI } from "./geminiCapabilitySpi.ts"
import {
  buildTextModelUsage,
  readStringField,
} from "../textModelUsage.ts"
import type {
  TextModelInvocationOptions,
  TextModelUsage,
} from "../textModels.ts"
import { isRecord } from "../../isRecord.ts"

export function readGeminiText(value: unknown): string {
  if (!isRecord(value)) return ""
  return typeof value.text === "string" ? value.text : ""
}

export function updateGeminiUsageSnapshot(
  snapshot: Record<string, unknown>,
  chunk: unknown,
) {
  if (!isRecord(chunk)) return
  const responseId = readStringField(chunk, ["responseId", "id"])
  if (responseId) snapshot.responseId = responseId
  if (isRecord(chunk.usageMetadata)) snapshot.usageMetadata = chunk.usageMetadata
}

export function extractGeminiUsage(
  result: unknown,
  options: TextModelInvocationOptions,
): TextModelUsage {
  // Token counts come from the capability SPI's parser, not from a
  // Gemini-private reader. An unparseable or usage-less payload yields
  // "absent", which stays UNKNOWN below instead of collapsing to zero.
  const parsed = parseCodevalancheProviderReportedUsage("gemini", {
    modelId: options.modelId,
    payload: result,
  })
  const reported: CodevalancheProviderReportedUsage | null =
    parsed.status === "reported" ? parsed.usage : null
  return buildTextModelUsage({
    provider: "gemini",
    modelId: options.modelId,
    // Response identity is not usage: it survives a payload that reported no
    // token at all, which is exactly when the parser returns "absent".
    providerRequestId: reported?.providerRequestId ?? readStringField(result, ["responseId", "id"]),
    inputTokens: reported?.inputTokens ?? null,
    outputTokens: reported?.outputTokens ?? null,
    totalTokens: reported?.totalTokens ?? null,
    // Documented fields the pre-kernel reader dropped: cache READ is a subset
    // of the prompt count (inclusive accounting, the builder's default) and
    // thoughts are Gemini's reasoning-output count. Unknown stays null.
    cacheReadInputTokens: reported?.cacheReadInputTokens ?? null,
    reasoningOutputTokens: reported?.reasoningOutputTokens ?? null,
    // Read off the SPI declaration rather than restated here, so the parser
    // door and the accounting door cannot drift into judging the same total by
    // two different rules.
    reportedTotalScope: GEMINI_CAPABILITY_SPI.reportedTotalScope,
  })
}


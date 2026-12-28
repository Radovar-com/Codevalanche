import { isRecord } from "../isRecord.ts"
import { nativeSendOutcomes, transcriptDigest } from "./codevalancheProtocolReads.ts"

function present(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

// A legacy or inconsistent optional verdict must not hide a valid last state.
export function readSendFinal(value: unknown, runId: string, cursor: number) {
  if (!isRecord(value) || !present(value.requestId) || value.runId !== runId || !cursor || value.headSeq !== cursor ||
      (value.finalText !== undefined && typeof value.finalText !== "string") ||
      (value.assistantBodySha256 !== undefined && (typeof value.assistantBodySha256 !== "string" ||
        !transcriptDigest.test(value.assistantBodySha256)))) return null
  const status = isRecord(value.state) && value.state.status
  const outcome = nativeSendOutcomes.find(([key]) => key === status)?.[1]
  const usage = value.usageRateLimit
  const rate = isRecord(usage) && present(usage.providerId) &&
    [usage.fiveHourStatus, usage.rateLimitType].every(field => field == null || typeof field === "string") &&
    [usage.fiveHourResetsAt, usage.rateLimitObservedAt].every(field => field == null || Number.isFinite(field))
  return {
    headSeq: cursor,
    ...(value.ok && outcome && outcome === value.nativeTerminalOutcome ? { nativeTerminalOutcome: outcome } : {}),
    ...(value.finalText !== undefined ? { finalText: value.finalText } : {}),
    ...(value.assistantBodySha256 !== undefined ? { assistantBodySha256: value.assistantBodySha256 } : {}),
    ...(rate ? { usageRateLimit: usage } : {}),
  }
}

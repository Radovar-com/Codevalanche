/**
 * CV-023 (security audit, 17 Oct 2026): a bounded, redacted summary of a
 * provider's error body. The value/key redaction itself lives in the logger
 * (`lib/observability/logger.ts`), which every provider already loads, so the
 * sidecar's readiness graph does not grow by a module.
 */
import { redactSecretValuesInText } from "./logger.ts"

export {
  SECRET_REDACTION_CENSOR,
  isSecretFieldName,
  redactSecretValuesInText,
  redactSecretsDeep,
} from "./logger.ts"

const PROVIDER_ERROR_SUMMARY_LIMIT = 300

/**
 * A bounded, redacted one-line summary of a provider's error body, for a thrown
 * Error's message. The raw body is never embedded: a JSON error keeps only its
 * `type`, `code` and `message` (what the failure presentation classifies on);
 * anything else keeps at most its first characters. Both are value-redacted.
 */
export function summarizeProviderErrorBody(raw: string): string {
  const text = String(raw ?? "")
  let summary = ""
  try {
    const parsed = JSON.parse(text) as unknown
    const error = parsed && typeof parsed === "object"
      ? ((parsed as Record<string, unknown>).error ?? parsed) as unknown
      : null
    if (error && typeof error === "object") {
      const record = error as Record<string, unknown>
      summary = ["type", "code", "status", "message"]
        .map((field) => typeof record[field] === "string" || typeof record[field] === "number" ? `${field}=${String(record[field])}` : "")
        .filter(Boolean)
        .join(" ")
    } else if (typeof error === "string") {
      summary = error
    }
  } catch {
    summary = text
  }
  const oneLine = redactSecretValuesInText(summary.replace(/\s+/gu, " ").trim())
  if (!oneLine) return "(no readable error body)"
  return oneLine.length > PROVIDER_ERROR_SUMMARY_LIMIT ? `${oneLine.slice(0, PROVIDER_ERROR_SUMMARY_LIMIT)}…` : oneLine
}

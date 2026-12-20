import { isRecord } from "../isRecord.ts"
/**
 * Q49 — "the Codex sign-in expired" is its own verdict, not a generic failure.
 *
 * The Claude side of Q49 was measured on 0.2.7811 (25 Sep 2026): a run ended
 * with `Failed to authenticate: OAuth session expired and could not be
 * refreshed` and the person was told the CLI "ended the run without explaining
 * why". The Codex app-server has the same situation: a turn that the backend
 * refuses for authentication ends with an `error` notification (or a failed
 * `turn/completed`) whose `codexErrorInfo` is `"unauthorized"`, or whose
 * transport status is 401, and whose message asks to sign in again. Before
 * this, every such turn was filed as `codex_cli_run_failed` and showed the raw
 * provider sentence with no way to the fix.
 *
 * Pure and total: a shape it does not recognise is simply not a sign-in
 * refusal. Transient refusals the CLI retries itself never reach this check
 * (the caller only asks for a terminal error).
 */

const CODEX_SIGN_IN_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\b401\b[^.]*\bunauthori[sz]ed\b/iu,
  /\bauthentication token (?:has |is )?expired\b/iu,
  /\b(?:access|refresh) token (?:has expired|is expired|could not be refreshed|was already used|has already been used)\b/iu,
  /\b(?:please )?(?:try )?(?:sign|log)(?:ging)?[ -]?in again\b/iu,
  /\bnot (?:signed|logged) in\b/iu,
]

/** `codexErrorInfo` is `"unauthorized"`, or a transport variant carrying HTTP 401. */
function isUnauthorizedErrorInfo(info: unknown): boolean {
  if (typeof info === "string") return info.trim().toLowerCase() === "unauthorized"
  if (!isRecord(info)) return false
  for (const variant of Object.values(info)) {
    if (!isRecord(variant)) continue
    const status = variant.httpStatusCode ?? variant.http_status_code
    if (status === 401) return true
  }
  return false
}

export function isCodexCliSignInRefusal(value: unknown, message: string): boolean {
  const record = isRecord(value) ? value : null
  const error = record && isRecord(record.error) ? record.error : null
  if (isUnauthorizedErrorInfo(error?.codexErrorInfo) || isUnauthorizedErrorInfo(record?.codexErrorInfo)) return true
  for (const status of [record?.status, record?.statusCode, error?.status, error?.statusCode]) {
    if (status === 401) return true
  }
  const text = String(message || "")
  return CODEX_SIGN_IN_MESSAGE_PATTERNS.some((pattern) => pattern.test(text))
}

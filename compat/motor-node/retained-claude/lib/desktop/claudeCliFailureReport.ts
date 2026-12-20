import { redactExternalAgentDiagnosticText } from "../../../../../lib/agent/codevalancheAgentExternalAgentRunHelpers.ts"
import { isRecord } from "./claudeCliRunHelperUtils.ts"

/**
 * What a Claude Code frame SAYS about a failure, read the way the CLI wrote it.
 *
 * Lot fidelitate F3/F4 (9 Oct 2026): moved here from the stream collector,
 * with the readings that collector was missing -- `errors[]`,
 * `api_error_status`, `api_error_code` -- and without the transport error it
 * used to invent for every error `result`.
 */

/**
 * The user-actionable facts inside one Claude transport frame.
 *
 * Claude Code has been observed spelling the same three facts several ways
 * across its `system/api_retry` and terminal `result` frames, and a reader that
 * knew only one spelling produced "Running desktop agent" for three minutes.
 * Nothing is invented: every field stays null when the frame did not say.
 *
 * The typed CODE is the part that matters most for a local run — the loopback
 * facade answers `codevalanche_llama_server_executable_missing`, and printing
 * that verbatim is the difference between a user who can act and one who waits.
 */
export function readClaudeCliTransportRetryFrame(event: Record<string, unknown>): {
  readonly attempt: number | null
  readonly status: number | null
  readonly code: string | null
  readonly reason: string
  readonly maxAttempts: number | null
  readonly retryDelayMs: number | null
  /** The facade's typed code was in the message text (a transport refusal, whatever the frame's subtype). */
  readonly typedTransportCode: boolean
} {
  const error = isRecord(event.error) ? event.error : null
  const nested = error && isRecord(error.error) ? error.error : null
  const readInteger = (value: unknown) => (
    Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
  )
  const attempt = readInteger(event.attempt) ?? readInteger(event.retry) ?? readInteger(event.attempt_number)
  // Q83 (lot D — D6): Claude Code writes the HTTP status of a retried request
  // as `error_status` ({"subtype":"api_retry","attempt":2,"max_retries":10,
  // "retry_delay_ms":20000,"error_status":429,"error":"rate_limit"}). None of
  // the spellings below is that one, so a real 429 reached the row as the bare
  // category "rate_limit" and F-7's permanent-status check never saw a status.
  // F3/F4 (lot fidelitate, 9 Oct 2026): a terminal `result` names the failed
  // request's status and code as `api_error_status` / `api_error_code`; they
  // were never read, so the row lost the one number the CLI did give.
  const status = readInteger(event.status)
    ?? readInteger(event.statusCode)
    ?? readInteger(event.status_code)
    ?? readInteger(event.error_status)
    ?? readInteger(event.api_error_status)
    ?? readInteger(error?.status)
    ?? readInteger(error?.statusCode)
  const maxAttempts = readInteger(event.max_retries) ?? readInteger(event.maxRetries)
  const retryDelayMs = Number.isSafeInteger(event.retry_delay_ms) && (event.retry_delay_ms as number) >= 0
    ? event.retry_delay_ms as number
    : null
  const rawMessage = firstNonEmptyString([
    event.message,
    error?.message,
    nested?.message,
    event.error,
    event.result,
    readClaudeCliResultErrorsText(event.errors),
  ]) || ""
  const declaredCode = firstNonEmptyString([
    event.code,
    event.api_error_code,
    error?.code,
    error?.type,
    nested?.code,
    nested?.type,
  ])
  // The facade puts its typed code at the head of the message text, which is
  // the only place it survives Claude's own envelope. `context_window_exceeded`
  // (F-5) is named beside the Codevalanche family because it is the one typed
  // code the ENGINE emits under an Anthropic-shaped name, and the run row is
  // where a user learns their prompt did not fit.
  const embeddedCode = /(?:^|[\s"'{])(codevalanche_[a-z0-9_]+|context_window_exceeded|slot_queue_full)/u
    .exec(rawMessage)?.[1] ?? null
  const code = embeddedCode ?? (declaredCode && declaredCode.length <= 120 ? declaredCode : null)
  const parts = [
    status === null ? null : `HTTP ${status}`,
    rawMessage || null,
  ].filter((part): part is string => Boolean(part))
  return {
    attempt,
    status,
    code,
    // Empty when the frame said nothing: F4, the caller decides whether a
    // line is owed at all (a retry frame) or not (a terminal result).
    reason: parts.join(" · "),
    maxAttempts,
    retryDelayMs,
    typedTransportCode: embeddedCode !== null,
  }
}

/** The row's line for a `system/api_retry` frame that carried no detail at all. */
export const CLAUDE_CLI_RETRY_FRAME_WITHOUT_DETAIL = "The harness reported a transport error with no detail."

/**
 * F4: an error `result` whose API request failed -- Claude Code's
 * `subtype: "success"` + `is_error: true` shape ("API Error: 400 …",
 * "Failed to authenticate …"), or any result that names the request's status
 * or carries the engine facade's typed refusal (RC-4), whatever its subtype.
 * A turn that ended on its own limits or inside the CLI (`error_max_turns`,
 * `error_max_budget_usd`, `error_during_execution` with only `errors[]`) had
 * no transport error.
 */
export function isClaudeCliApiErrorResult(
  event: Record<string, unknown>,
  reading: Pick<ReturnType<typeof readClaudeCliTransportRetryFrame>, "status" | "typedTransportCode">,
): boolean {
  if (reading.status !== null || reading.typedTransportCode) return true
  return event.subtype === undefined || event.subtype === null || event.subtype === "success"
}

/** `errors[]` of an error result, one line each, as the CLI wrote them; null when it carried none. */
function readClaudeCliResultErrorsText(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  const lines = value.flatMap((entry) => {
    const text = typeof entry === "string"
      ? entry.trim()
      : isRecord(entry) ? firstNonEmptyString([entry.message, entry.error, entry.detail, entry.reason]) : null
    return text ? [text] : []
  })
  return lines.length > 0 ? lines.join("\n") : null
}

/**
 * What the CLI itself said about a failed turn (F3/F4, lot fidelitate, 9 Oct
 * 2026), verbatim: its `result` text, every line of `errors[]` (the only words
 * `error_during_execution`, `error_max_turns` and `error_max_budget_usd`
 * carry), then the request's `api_error_status` / `api_error_code` when the
 * words do not already name them. `errors[]` used to be ignored, so those
 * turns read "claude reported an error result" while the CLI had said why.
 *
 * `inCliWords` is false only when the frame carried no words, no status, no
 * code and no error subtype; the line is then Codevalanche's own, and the
 * caller may put its own sentence in front of it.
 */
export function readClaudeCliFailureDetail(event: Record<string, unknown>): { readonly text: string; readonly inCliWords: boolean } {
  const words: string[] = []
  const say = (value: string | null) => {
    const text = value?.trim()
    if (text && !words.some((said) => said.includes(text))) words.push(text)
  }
  if (typeof event.result === "string") say(event.result)
  say(readClaudeCliResultErrorsText(event.errors))
  const error = isRecord(event.error) ? event.error : null
  if (words.length === 0) {
    say(firstNonEmptyString([event.message, event.error, error?.message, error?.error, error?.reason, error?.detail]))
  }
  const said = words.join("\n")
  const status = Number.isSafeInteger(event.api_error_status) && (event.api_error_status as number) > 0
    ? event.api_error_status as number
    : null
  const code = firstNonEmptyString([event.api_error_code])
  const request = [
    status !== null && !new RegExp(`(?:^|\\D)${status}(?:\\D|$)`, "u").test(said) ? `HTTP ${status}` : null,
    code && !said.includes(code) ? code : null,
  ].filter((part): part is string => Boolean(part))
  if (said || request.length > 0) {
    return { text: [said, request.join(" · ")].filter(Boolean).join(" · "), inCliWords: true }
  }
  // The subtype is the CLI's own name for how the turn ended.
  const subtype = typeof event.subtype === "string" && event.subtype.trim() && event.subtype.trim() !== "success"
    ? event.subtype.trim()
    : null
  if (subtype) return { text: subtype, inCliWords: true }
  const errorText = error
    ? firstNonEmptyString([error.type, error.code, error.status])
    : null
  const pieces = [
    "claude reported an error result",
    typeof event.code === "string" && event.code.trim() ? `code=${event.code.trim()}` : null,
    errorText ? `error=${errorText}` : null,
  ].filter((piece): piece is string => Boolean(piece))
  if (pieces.length > 1) return { text: pieces.join("; "), inCliWords: false }
  const compact = compactClaudeFailureEvent(event)
  return { text: compact ? `claude reported an error result; event=${compact}` : "claude reported an error result.", inCliWords: false }
}

function compactClaudeFailureEvent(event: Record<string, unknown>): string | null {
  const allowed: Record<string, unknown> = {}
  for (const key of ["type", "subtype", "code", "status", "message", "error"]) {
    const value = event[key]
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      allowed[key] = value
    } else if (isRecord(value)) {
      const nested: Record<string, unknown> = {}
      for (const nestedKey of ["type", "code", "status", "message", "reason", "detail"]) {
        const nestedValue = value[nestedKey]
        if (typeof nestedValue === "string" || typeof nestedValue === "number" || typeof nestedValue === "boolean") {
          nested[nestedKey] = nestedValue
        }
      }
      if (Object.keys(nested).length > 0) allowed[key] = nested
    }
  }
  if (Object.keys(allowed).length === 0) return null
  return redactExternalAgentDiagnosticText(JSON.stringify(allowed)).slice(0, 800)
}

function firstNonEmptyString(values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return null
}

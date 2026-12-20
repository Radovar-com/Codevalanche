import { buildCodevalancheHarnessTransportErrorEnvelope } from "../agent/codevalancheAgentHarnessTelemetry.ts"
import { CODEX_LOCAL_ANSWER_INCOMPLETE } from "./codexCliLocalTerminalContract.ts"
import { CODEVALANCHE_LOCAL_RESPONSE_STOP_CODES } from "./local-models/codevalancheLocalResponseCap.ts"
import { isRecord } from "../isRecord.ts"

type CodexCliCredentialRoute = "subscription" | "openai_api_key" | "local_engine" | "local_server" | "vendor_api_gateway"

export type CodexCliTransportErrorFrame = Readonly<{
  message: string
  redactedMessage: string
  observedStatus: number | null
  observedCode: string | null
  localSlotQueueFull: boolean
  willRetry: boolean
  /**
   * Managed-local only: ask the engine-death watch whether the engine is still
   * there. Every retry frame (as before) and, since D9, every TERMINAL frame
   * that is not one of the engine's own typed verdicts — a typed verdict was
   * written by a live engine, so probing it would prove nothing.
   */
  probeLocalEngine: boolean
  envelope: string
}>

const LOCAL_ENGINE_TYPED_VERDICT = /^(?:codevalanche_[a-z0-9_]+|context_window_exceeded|slot_queue_full|slot_wait_timeout|local_engine_[a-z0-9_]+)$/u

/** Read a native error once, before the provider mutates run state or emits it. */
export function readCodexCliTransportErrorFrame(input: {
  value: Record<string, unknown>
  credentialRoute: CodexCliCredentialRoute
  providerLabel: string
  redactText: (text: string) => string
  buildEnvelope?: typeof buildCodevalancheHarnessTransportErrorEnvelope
}): CodexCliTransportErrorFrame {
  const { value, credentialRoute } = input
  const isLocalRoute = credentialRoute === "local_engine" || credentialRoute === "local_server"
  const message = readCodexCliErrorMessage(value) || "Codex CLI reported an error."
  // A permanent API billing refusal can be wrapped in a native retry frame.
  const apiCreditsExhausted = credentialRoute === "openai_api_key"
    && /\byou have no credits remaining\b/iu.test(message)
  const nativeWillRetry = value.willRetry === true && !apiCreditsExhausted
  const observedStatus = readCodexErrorStatus(value)
  const observedCode = apiCreditsExhausted ? "codex_cli_api_credits_exhausted" : readCodexErrorCode(value, message)
  const localSlotQueueFull = credentialRoute === "local_engine" && observedCode === "slot_queue_full"
  // W6 item 10: an answer the engine stopped itself (a loop, a stall) ends the
  // turn exactly like a cut one: Codex's native retry would only run it again.
  const localIncomplete = credentialRoute === "local_engine" && (observedCode === CODEX_LOCAL_ANSWER_INCOMPLETE
    || (observedCode !== null && CODEVALANCHE_LOCAL_RESPONSE_STOP_CODES.has(observedCode)))
  const willRetry = nativeWillRetry && !localSlotQueueFull && !localIncomplete
  const redactedMessage = input.redactText(message)
  const retryCount = isLocalRoute ? null : readCodexRetryCount(value)
  return {
    message,
    redactedMessage,
    observedStatus,
    observedCode,
    localSlotQueueFull,
    willRetry,
    probeLocalEngine: credentialRoute === "local_engine"
      && (willRetry || observedCode === null || !LOCAL_ENGINE_TYPED_VERDICT.test(observedCode)),
    envelope: (input.buildEnvelope ?? buildCodevalancheHarnessTransportErrorEnvelope)({
      source: "codex_cli",
      retryable: willRetry,
      attempt: retryCount?.attempt ?? null,
      status: isLocalRoute ? observedStatus : observedStatus ?? readCodexErrorInfoHttpStatus(value),
      code: isLocalRoute ? observedCode : observedCode ?? readCodexRetryCategory(value),
      reason: redactedMessage,
      ...(isLocalRoute ? {} : {
        maxAttempts: retryCount?.maxAttempts ?? null,
        provider: input.providerLabel,
      }),
    }),
  }
}

/** The CLI puts the detailed cause ahead of its generic reconnecting line. */
export function readCodexCliErrorMessage(value: Record<string, unknown>): string | null {
  if (isRecord(value.error) && typeof value.error.additionalDetails === "string" && value.error.additionalDetails.trim()) {
    return value.error.additionalDetails
  }
  if (typeof value.message === "string" && value.message.trim()) return value.message
  if (isRecord(value.error) && typeof value.error.message === "string") return value.error.message
  return null
}

/** Only the native typed verdict, never its wording, can pause a subscription. */
export function isCodexUsageLimitExceeded(value: Record<string, unknown>): boolean {
  const error = isRecord(value.error) ? value.error : null
  return error?.codexErrorInfo === "usageLimitExceeded" || value.codexErrorInfo === "usageLimitExceeded"
}

/**
 * 14 Oct 2026: Codex's typed verdict that the model's context window is full
 * (`codexErrorInfo: "contextWindowExceeded"`, on the `error` notification and
 * on the failed turn). On the local route the facade now ends a turn that
 * filled the loaded window with `response.failed` /
 * `context_length_exceeded`, and this is how Codex reports it back. The typed
 * value is read, never Codex's fixed English sentence beside it.
 */
export function isCodexContextWindowExceeded(value: Record<string, unknown>): boolean {
  const error = isRecord(value.error) ? value.error : null
  return error?.codexErrorInfo === "contextWindowExceeded" || value.codexErrorInfo === "contextWindowExceeded"
}

/** Pinned native spelling: `Reconnecting... 2/5`. */
function readCodexRetryCount(value: Record<string, unknown>): { attempt: number; maxAttempts: number } | null {
  const error = isRecord(value.error) ? value.error : null
  const text = typeof error?.message === "string" ? error.message.trim() : ""
  const match = /^Reconnecting\.\.\. (\d{1,3})\/(\d{1,3})(?:\s|$)/u.exec(text)
  if (!match) return null
  const attempt = Number(match[1])
  const maxAttempts = Number(match[2])
  return attempt >= 1 && maxAttempts >= attempt ? { attempt, maxAttempts } : null
}

function readCodexErrorInfoHttpStatus(value: Record<string, unknown>): number | null {
  const error = isRecord(value.error) ? value.error : null
  const info = error?.codexErrorInfo ?? value.codexErrorInfo
  if (!isRecord(info)) return null
  for (const variant of Object.values(info)) {
    const status = isRecord(variant) ? variant.httpStatusCode : null
    if (Number.isSafeInteger(status) && (status as number) > 0) return status as number
  }
  return null
}

function readCodexRetryCategory(value: Record<string, unknown>): string | null {
  const error = isRecord(value.error) ? value.error : null
  const info = error?.codexErrorInfo ?? value.codexErrorInfo
  if (info === "rateLimitExceeded") return "rate_limited"
  if (info === "serverOverloaded") return "overloaded"
  return null
}

function readCodexErrorStatus(value: Record<string, unknown>): number | null {
  const error = isRecord(value.error) ? value.error : null
  for (const candidate of [value.status, value.statusCode, error?.status, error?.statusCode]) {
    if (Number.isSafeInteger(candidate) && (candidate as number) > 0) return candidate as number
  }
  return null
}

function readCodexErrorCode(value: Record<string, unknown>, message: string): string | null {
  // The typed verdict first: it is the facade's own code, under Codex's name.
  if (isCodexContextWindowExceeded(value)) return "context_window_exceeded"
  const embedded = /(?:^|[\s"'{])(codevalanche_[a-z0-9_]+|context_window_exceeded|slot_queue_full)/u.exec(message)?.[1]
  if (embedded) return embedded
  const error = isRecord(value.error) ? value.error : null
  for (const candidate of [value.code, error?.code, error?.type]) {
    if (typeof candidate === "string" && candidate.trim() && candidate.trim().length <= 120) {
      return candidate.trim()
    }
  }
  return null
}


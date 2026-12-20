/**
 * W6 item 10 (owner, 16 Oct 2026): a cap on ONE local answer, never on a task.
 *
 * engine-control (`local_response_guard.rs`) owns the behaviour; this module
 * is its TypeScript mirror for the settings screen and the run ending. Pure:
 * client code may import it. The parity test reads both sides.
 *
 * - Automatic: no separate output ceiling below the loaded window. The
 *   request budget accounts for the prompt. A person can set a number per model
 *   (`responseTokenCaps` in the runtime settings file, keyed like
 *   `modelSettings`, kept OUTSIDE it so an older engine never refuses a record).
 * - A cut at the cap ends as `codevalanche_local_answer_incomplete`; an
 *   obvious repetition loop or a stall after generation started end with the
 *   two codes below. All three are failures, never a success.
 * - Remote kill switch feature `localResponseCap`: off = the old behaviour.
 */
export const CODEVALANCHE_LOCAL_RESPONSE_CAPS_FIELD = "responseTokenCaps"
export const CODEVALANCHE_LOCAL_RESPONSE_MIN_CAP = 256
export const CODEVALANCHE_LOCAL_RESPONSE_MAX_CAP = 1048576
const CODEVALANCHE_LOCAL_RESPONSE_REPETITION_CODE = "codevalanche_local_response_repetition"
const CODEVALANCHE_LOCAL_RESPONSE_STALLED_CODE = "codevalanche_local_response_stalled"
/** The env var through which engine-control reads the signed kill-switch state. */
export const CODEVALANCHE_ENGINE_CONTROL_KILL_SWITCH_PATH_ENV = "CODEVALANCHE_REMOTE_KILL_SWITCH_PATH"

/** Automatic cap for a known window; null when the window is unknown. */
export function resolveCodevalancheLocalAutoResponseCap(windowTokens: number | null | undefined): number | null {
  if (typeof windowTokens !== "number" || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) return null
  return windowTokens
}

export function isValidCodevalancheLocalResponseCap(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
    && value >= CODEVALANCHE_LOCAL_RESPONSE_MIN_CAP && value <= CODEVALANCHE_LOCAL_RESPONSE_MAX_CAP
}

/** The engine's codes for an answer it stopped on its own: never retried, never a success. */
export const CODEVALANCHE_LOCAL_RESPONSE_STOP_CODES: ReadonlySet<string> = new Set([
  CODEVALANCHE_LOCAL_RESPONSE_REPETITION_CODE,
  CODEVALANCHE_LOCAL_RESPONSE_STALLED_CODE,
])

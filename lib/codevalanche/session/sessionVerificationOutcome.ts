/**
 * WHAT THE CENTRAL CHECK ACTUALLY ANSWERED — as a type, all the way to the
 * client.
 *
 * THE DEFECT THIS CLOSES (plan Lot 1, box 2a). `resolveSession` wrapped the
 * central account check in `try { … } catch {}` and threw ONE 401 with the
 * reason `central-account-unavailable-or-revoked` for every possible failure.
 * The name admits the confusion, and the collapse is worse than imprecise: the
 * information already EXISTS upstream and is destroyed here.
 *
 *   `accountOperations.ts` throws `sign_in_required` (401), `account_inactive`
 *   (401), `session_revoked` (401) and `email_verification_required` (403);
 *   `verifySupabaseDesktopAccess` throws `account_session_revoked` for a 401/403
 *   from the account service and `account_status_unavailable` for everything
 *   else, and `verifySupabaseDesktopSession` throws `account_session_expired`
 *   when the sidecar holds no entry; `oidcAdmission` already distinguishes 503
 *   from 401 on exactly this basis; and a database outage inside
 *   `withCodevalancheAccountsTransaction` throws an untyped exception.
 *
 * All of them left the sidecar as the same 401. The renderer then had one
 * bucket, `authentication`, for "your session was revoked" and "the account
 * service did not answer" — which is how a network blip becomes a sign-out.
 *
 * A TRANSPORT EXCEPTION IS NEVER A REVOCATION. That is the whole rule. An error
 * this module does not recognise is `unavailable`, never `revocation-confirmed`:
 * the unknown case must fail towards "we could not establish authority", which
 * refuses the operation (see `statusForCodevalancheSessionVerificationOutcome`)
 * without claiming the credential is dead.
 */

export type CodevalancheSessionVerificationOutcome =
  /** The central check confirmed the session. */
  | "valid"
  /** The session's own lifetime ended. Signing in again is the remedy. */
  | "expiry-confirmed"
  /** The account service said this session/identity may no longer be used. */
  | "revocation-confirmed"
  /** Authority could not be established: unreachable, timed out, 5xx, unknown. */
  | "unavailable"
  /** An answer arrived and could not be read as either an answer or a refusal. */
  | "invalid-response"

/**
 * The reason strings that travel to the client with an unavailability, so a
 * renderer reading a body (rather than only a status code) reaches the same
 * classification. Kept as a list because the proxy in the packaged shell
 * rewrites statuses in some paths but never the body.
 */
const CODEVALANCHE_SESSION_UNAVAILABLE_REASONS = [
  "central-account-unavailable",
  "account-session-unavailable",
] as const

export const CODEVALANCHE_SESSION_VERIFICATION_REASONS: Record<
  Exclude<CodevalancheSessionVerificationOutcome, "valid">,
  string
> = {
  "expiry-confirmed": "central-account-session-expired",
  "revocation-confirmed": "central-account-session-revoked",
  unavailable: "central-account-unavailable",
  "invalid-response": "central-account-invalid-response",
}

/**
 * Reasons OTHER paths publish for the same outcomes.
 *
 * `resolveSession` raises `identity-session-expired` itself, before the central
 * check runs, when the cookie's own `expiresAt` is in the past — the same answer
 * as a confirmed central expiry, from a different place. `identity-session-invalid`
 * is an expiry statement too: a cookie whose expiry cannot be parsed is not
 * usable and signing in again is the remedy, which is the one thing that
 * distinguishes an expiry from a revocation for the reader.
 */
const ADDITIONAL_CLIENT_REASON_OUTCOMES: Record<string, Exclude<CodevalancheSessionVerificationOutcome, "valid">> = {
  "identity-session-expired": "expiry-confirmed",
  "identity-session-invalid": "expiry-confirmed",
}

/**
 * THE ONE TABLE BOTH ENDS READ (review finding 2).
 *
 * The client had its own two string literals — `identity-session-expired` and
 * `account-session-expired`, the second of which nothing in the repo has ever
 * emitted — and matched neither of the reasons this module publishes. So the
 * server said `central-account-session-expired`, the client fell through to the
 * `else`, and an expiry reached the reader as a revocation: the wrong statement
 * and the wrong remedy.
 *
 * It is derived from `CODEVALANCHE_SESSION_VERIFICATION_REASONS` and
 * `CODEVALANCHE_SESSION_UNAVAILABLE_REASONS` rather than restating them, so a
 * reason added to the route's table is classified by the client the moment it
 * exists, instead of quietly becoming a revocation.
 */
export const CODEVALANCHE_SESSION_CLIENT_REASON_OUTCOMES: Readonly<
  Record<string, Exclude<CodevalancheSessionVerificationOutcome, "valid">>
> = Object.freeze({
  ...ADDITIONAL_CLIENT_REASON_OUTCOMES,
  ...Object.fromEntries(CODEVALANCHE_SESSION_UNAVAILABLE_REASONS.map((reason) => [reason, "unavailable" as const])),
  ...Object.fromEntries(
    (Object.entries(CODEVALANCHE_SESSION_VERIFICATION_REASONS) as
      [Exclude<CodevalancheSessionVerificationOutcome, "valid">, string][])
      .map(([outcome, reason]) => [reason, outcome]),
  ),
})

/**
 * The outcome a body's reason list states, or null when it states none.
 *
 * A definitive answer wins over an inconclusive one when both are present: a
 * body that names both a revocation and an unavailability has been told the
 * credential is gone, and retrying it forever is not the remedy. Between the two
 * definitive ones, expiry wins — it is the narrower statement and the one with a
 * remedy the reader can act on.
 */
export function classifyCodevalancheSessionClientReasons(
  reasons: readonly string[],
): Exclude<CodevalancheSessionVerificationOutcome, "valid"> | null {
  const found = new Set(
    reasons
      .map((reason) => CODEVALANCHE_SESSION_CLIENT_REASON_OUTCOMES[reason])
      .filter((outcome): outcome is Exclude<CodevalancheSessionVerificationOutcome, "valid"> => Boolean(outcome)),
  )
  if (found.size === 0) return null
  for (const outcome of ["expiry-confirmed", "revocation-confirmed", "invalid-response", "unavailable"] as const) {
    if (found.has(outcome)) return outcome
  }
  return null
}

/**
 * The HTTP status each outcome answers with.
 *
 * 503 for `unavailable` is the load-bearing one: it is the difference between
 * "sign in again" and "we could not ask". `oidcAdmission` has answered 503 for
 * exactly this case since before the plan; this makes the session route agree
 * with it. 502 marks an answer that was not usable, which is a server-side
 * fault and not something the caller can fix by signing in.
 */
export function statusForCodevalancheSessionVerificationOutcome(
  outcome: CodevalancheSessionVerificationOutcome,
): 200 | 401 | 502 | 503 {
  switch (outcome) {
    case "valid": return 200
    case "expiry-confirmed": return 401
    case "revocation-confirmed": return 401
    case "invalid-response": return 502
    case "unavailable": return 503
  }
}

/**
 * Errors whose message names a definitive answer about this session. Everything
 * NOT in here is an unavailability.
 */
const EXPIRY_REASONS = new Set([
  "account_session_expired",
  "identity-session-expired",
  "session_expired",
])

const REVOCATION_REASONS = new Set([
  "account_session_revoked",
  "session_revoked",
  "account_inactive",
  "sign_in_required",
  "subject_mismatch",
  "identity_link_required",
])

/**
 * Answers that are about the ACCOUNT rather than about the session: the caller
 * is known, the credential is fine, and a step is missing. They keep their own
 * status (403) instead of being folded into a 401 that asks for a sign-in the
 * user has already done.
 */
const ACCOUNT_STEP_REASONS = new Set([
  "email_verification_required",
])

export type CodevalancheSessionVerificationFailure = {
  outcome: Exclude<CodevalancheSessionVerificationOutcome, "valid">
  /** The reason string to publish. Never a token, never a secret. */
  reason: string
  status: 401 | 403 | 502 | 503
  /** True when the classification came from a recognised answer. */
  recognized: boolean
}

/**
 * Classifies whatever the central check threw.
 *
 * `status` on the error wins when the thrower already decided one (an
 * `AccountOperationError` carries 401/403), because that decision was made with
 * more context than a message match. An unrecognised message is `unavailable`
 * with 503 — deliberately, so an unknown fault refuses the request without
 * telling the user their account was revoked.
 */
export function classifyCodevalancheSessionVerificationFailure(
  error: unknown,
): CodevalancheSessionVerificationFailure {
  // READ THE MESSAGE BY SHAPE, NOT BY `instanceof`. An error thrown across a
  // module realm — a VM context in the suites that slice this file, or one of
  // the separate Turbopack realms the packaged server runs — is not an
  // `instanceof Error` of THIS realm, and an `instanceof` check silently
  // classified every such answer as unavailable. That is the safe direction,
  // but it also means a real revocation raised in another realm would have been
  // reported as an outage.
  const raw = (error as { message?: unknown } | null | undefined)?.message
  const message = typeof raw === "string" ? raw.trim() : ""
  const declaredStatus = typeof (error as { status?: unknown })?.status === "number"
    ? Number((error as { status: number }).status)
    : null
  if (ACCOUNT_STEP_REASONS.has(message)) {
    return { outcome: "revocation-confirmed", reason: message, status: 403, recognized: true }
  }
  if (EXPIRY_REASONS.has(message)) {
    return {
      outcome: "expiry-confirmed",
      reason: CODEVALANCHE_SESSION_VERIFICATION_REASONS["expiry-confirmed"],
      status: 401,
      recognized: true,
    }
  }
  if (REVOCATION_REASONS.has(message)) {
    return {
      outcome: "revocation-confirmed",
      reason: CODEVALANCHE_SESSION_VERIFICATION_REASONS["revocation-confirmed"],
      status: declaredStatus === 403 ? 403 : 401,
      recognized: true,
    }
  }
  if (message === "account_status_unavailable" || message === "account_service_unconfigured") {
    return {
      outcome: "unavailable",
      reason: CODEVALANCHE_SESSION_VERIFICATION_REASONS.unavailable,
      status: 503,
      recognized: true,
    }
  }
  // An account service that answered with something unreadable. Distinguished
  // from "did not answer" because retrying is not the remedy for it.
  if (message === "account_response_invalid" || message === "account_access_token_missing") {
    return {
      outcome: "invalid-response",
      reason: CODEVALANCHE_SESSION_VERIFICATION_REASONS["invalid-response"],
      status: 502,
      recognized: true,
    }
  }
  return {
    outcome: "unavailable",
    reason: CODEVALANCHE_SESSION_VERIFICATION_REASONS.unavailable,
    status: 503,
    recognized: false,
  }
}

import type { Decision, DecisionStatus } from "./sessionTypes.ts"

/**
 * An authentication refusal is not always a refusal.
 *
 * `DecisionStatus` is the AUTHORIZATION verdict's vocabulary (200/401/403/404)
 * and stays as it is. Authentication has two more answers the plan's box 2a
 * requires to be distinguishable from a refusal: 503 when authority could not be
 * established at all, and 502 when the account service answered with something
 * unusable. Folding either into 401 is what told a user with a perfectly valid
 * credential that they had been signed out.
 */
export type CodevalancheSessionAuthStatus = DecisionStatus | 502 | 503

export class SessionAuthError extends Error {
  status: CodevalancheSessionAuthStatus
  reasons: string[]

  constructor(message: string, status: CodevalancheSessionAuthStatus = 401, reasons: string[] = []) {
    super(message)
    this.name = "SessionAuthError"
    this.status = status
    this.reasons = reasons
  }
}

export class SessionAuthzError extends Error {
  status: DecisionStatus
  decision: Decision

  constructor(decision: Decision, message?: string) {
    super(message || decision.detail || `Access denied for action with status ${decision.status}.`)
    this.name = "SessionAuthzError"
    this.status = decision.status
    this.decision = decision
  }
}

export class SessionConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SessionConfigError"
  }
}

export function notFoundAuthzError(detail = "Resource not found."): SessionAuthzError {
  return new SessionAuthzError({
    allowed: false,
    status: 404,
    reason: "cross-tenant",
    detail,
  })
}

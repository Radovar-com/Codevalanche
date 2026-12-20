import type { ApplicationErrorInfo } from "../errors/applicationError.ts"

/** Shared public meaning of a rejected limit; counts and reset times stay on their existing contracts. */
export const RATE_LIMIT_EXCEEDED_ERROR_INFO: ApplicationErrorInfo = Object.freeze({
  code: "rate_limit_exceeded",
  area: "limits",
  messageKey: "errors.limits.exceeded",
  retryable: true,
})

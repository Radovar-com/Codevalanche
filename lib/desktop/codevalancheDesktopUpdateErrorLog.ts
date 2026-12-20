import { ApplicationError } from "../errors/applicationError.ts"
import { createLogger } from "../observability/logger.ts"
import { toCodevalancheDesktopUpdateError } from "./codevalancheDesktopUpdateErrors.ts"

export type CodevalancheDesktopUpdateErrorLog = {
  error: (fields: Record<string, unknown>, message: string) => void
}
export type CodevalancheDesktopUpdateServiceLog = {
  warn: (fields: Record<string, unknown>, message: string) => void
  error?: CodevalancheDesktopUpdateErrorLog["error"]
}
let sharedLog: ReturnType<typeof createLogger> | undefined

/** Unexpected boundary failures use the central journal; causes never enter the response. */
export function recordCodevalancheDesktopUpdateBoundaryFailure(
  cause: unknown,
  event: "update_download_get_failed" | "update_download_post_failed" | "update_status_get_failed" | "update_idle_get_failed",
  log?: CodevalancheDesktopUpdateErrorLog,
  publicCode?: "update_activity_unavailable",
): ApplicationError {
  const metadata = toCodevalancheDesktopUpdateError(publicCode ?? cause)
  const error = publicCode ? new ApplicationError({
    code: metadata.code, area: "updates", messageKey: metadata.messageKey, retryable: metadata.retryable, cause,
  }) : metadata
  const logger = log ?? (sharedLog ??= createLogger("desktop.updates"))
  logger.error({ code: error.code, event, error }, "Update operation failed")
  return error
}

/** Observer failures are journal events; they never become update state failures. */
export function recordCodevalancheDesktopUpdateListenerFailure(
  cause: unknown,
  log?: { warn: (fields: Record<string, unknown>, message: string) => void },
): void {
  const error = new ApplicationError({ code: "update_listener_failed", area: "updates",
    messageKey: "errors.updates.failed", retryable: false, cause })
  const logger = log ?? (sharedLog ??= createLogger("desktop.updates"))
  logger.warn({ code: error.code, event: "update_listener_failed", error }, "Update state observer failed")
}

/** Record the cause before a service catch reduces it to an existing state/code. */
export function recordCodevalancheDesktopUpdateServiceFailure(
  cause: unknown,
  code: string,
  phase: "check" | "transfer" | "recovery" | "clear" | "staging-sweep" | "reconciliation" | "active-transfer",
  log?: CodevalancheDesktopUpdateServiceLog,
  level: "warn" | "error" = "error",
): void {
  const metadata = toCodevalancheDesktopUpdateError(code)
  const error = new ApplicationError({ code: metadata.code, area: "updates",
    messageKey: metadata.messageKey, retryable: metadata.retryable, cause })
  const logger = level === "error" && !log?.error
    ? (sharedLog ??= createLogger("desktop.updates")) : log ?? (sharedLog ??= createLogger("desktop.updates"))
  logger[level]!({ code: error.code, event: "update_service_failed", phase, error }, "Update service operation failed")
}

import { ApplicationError, type ApplicationErrorMessageKey } from "../errors/applicationError.ts"

type UpdateFailure = { readonly messageKey: ApplicationErrorMessageKey; readonly retryable: boolean }
const failures: Record<string, UpdateFailure> = Object.create(null) as Record<string, UpdateFailure>
function register(codes: readonly string[], messageKey: ApplicationErrorMessageKey, retryable: boolean): void {
  for (const code of codes) failures[code] = { messageKey, retryable }
}

register([
  "update_failed", "update_check_failed", "update_clear_failed", "update_transport_failed",
  "update_installer_promotion_failed", "update_metadata_persist_failed",
], "errors.updates.failed", true)
register([
  "update_feed_unreachable", "update_feed_unavailable", "update_feed_not_ready",
  "update_bridge_failed", "update_activity_unavailable",
], "errors.updates.unavailable", true)
register([
  "update_delivery_not_configured", "update_feed_not_published", "update_current_version_unknown",
  "no_update_candidate", "no_active_download", "admission_unconfigured",
  "update_channel_mismatch", "update_rollout_not_eligible", "update_halted_by_publisher",
], "errors.updates.unavailable", false)
register([
  "update_download_already_running", "update_operation_in_progress",
], "errors.updates.busy", true)
register([
  "unsupported_update_action", "update_feed_invalid", "update_feed_too_large",
  "update_artifact_url_invalid", "update_version_invalid", "update_channel_invalid",
  "update_commit_invalid", "update_file_name_invalid", "update_expected_total_invalid",
  "update_staging_requires_clear", "update_total_mismatch", "update_content_range_invalid",
  "update_range_not_satisfiable",
], "errors.updates.invalid", false)
register([
  "update_checksum_mismatch", "update_staging_artifact_corrupt", "update_integrity_contract_missing",
  "update_publisher_pins_required", "update_publisher_pins_invalid", "update_signer_pins_invalid",
  "update_signer_identity_required", "update_signer_identity_mismatch", "update_feed_trust_not_configured",
  "update_feed_unsigned", "update_feed_signature_invalid", "admission_rejected", "update_idle_caller_invalid",
], "errors.updates.trust", false)

/** Only documented update refusals may cross this boundary as public codes. */
export function toCodevalancheDesktopUpdateError(value: unknown): ApplicationError {
  let code = "update_failed"
  try {
    const candidate = typeof value === "string" ? value
      : value instanceof Error
        ? ("code" in value && typeof value.code === "string" ? value.code : value.message)
        : undefined
    if (candidate && Object.hasOwn(failures, candidate)) code = candidate
  } catch {
    // A foreign exception may itself contain throwing accessors.
  }
  if (value instanceof ApplicationError && value.area === "updates" && value.code === code) return value
  const metadata = failures[code]!
  return new ApplicationError({ code, area: "updates", ...metadata, cause: value })
}

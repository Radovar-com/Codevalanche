use serde_json::{json, Value};
/// Public error vocabulary mirrors codevalancheDesktopUpdateErrors.ts.
pub(crate) fn envelope(code: &str) -> Value {
    let (code, key, retryable) = match code {
        "update_failed"
        | "update_check_failed"
        | "update_clear_failed"
        | "update_transport_failed"
        | "update_installer_promotion_failed"
        | "update_metadata_persist_failed" => (code, "failed", true),
        "update_feed_unreachable"
        | "update_feed_unavailable"
        | "update_feed_not_ready"
        | "update_bridge_failed"
        | "update_activity_unavailable" => (code, "unavailable", true),
        "update_delivery_not_configured"
        | "update_feed_not_published"
        | "update_current_version_unknown"
        | "no_update_candidate"
        | "no_active_download"
        | "admission_unconfigured"
        | "update_channel_mismatch"
        | "update_rollout_not_eligible"
        | "update_halted_by_publisher" => (code, "unavailable", false),
        "update_download_already_running" | "update_operation_in_progress" => (code, "busy", true),
        "unsupported_update_action"
        | "update_feed_invalid"
        | "update_feed_too_large"
        | "update_artifact_url_invalid"
        | "update_version_invalid"
        | "update_channel_invalid"
        | "update_commit_invalid"
        | "update_file_name_invalid"
        | "update_expected_total_invalid"
        | "update_staging_requires_clear"
        | "update_total_mismatch"
        | "update_content_range_invalid"
        | "update_range_not_satisfiable" => (code, "invalid", false),
        "update_checksum_mismatch"
        | "update_staging_artifact_corrupt"
        | "update_integrity_contract_missing"
        | "update_publisher_pins_required"
        | "update_publisher_pins_invalid"
        | "update_signer_pins_invalid"
        | "update_signer_identity_required"
        | "update_signer_identity_mismatch"
        | "update_feed_trust_not_configured"
        | "update_feed_unsigned"
        | "update_feed_signature_invalid"
        | "admission_rejected"
        | "update_idle_caller_invalid" => (code, "trust", false),
        _ => ("update_failed", "failed", true),
    };
    json!({"ok":false,"error":code,"errorInfo":{"code":code,"area":"updates","messageKey":format!("errors.updates.{key}"),"retryable":retryable}})
}

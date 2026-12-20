//! The original closed Local Models error envelope, applied at the public boundary.
use serde_json::{json, Value};
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64().is_some_and(|n| n != 0.),
        Value::String(v) => !v.is_empty(),
        _ => true,
    }
}
fn known(code: &str) -> Option<&'static str> {
    if let Some(status) = code.strip_prefix("download_http_") {
        if status.len() == 3 && status.bytes().all(|b| b.is_ascii_digit()) {
            return Some("unavailable");
        }
    }
    Some(match code {
        "settings_unavailable"
        | "registry_writer_unavailable"
        | "codevalanche_local_engine_unreachable"
        | "codevalanche_local_inference_runtime_missing"
        | "codevalanche_llama_server_executable_missing"
        | "codevalanche_managed_model_not_installed"
        | "codevalanche_managed_engine_hardware_authority_failed"
        | "insufficient_memory"
        | "browse_model_not_found"
        | "orphan_not_found"
        | "runtime_pack_offline"
        | "download_redirect_limit"
        | "local_models_unavailable" => "unavailable",
        "local_ai_runtime_settings_unreadable"
        | "metadata_catalog_mismatch"
        | "metadata_json_invalid"
        | "metadata_shape_invalid"
        | "digest_mismatch"
        | "staging_artifact_invalid"
        | "runtime_pack_corrupt"
        | "local_models_corrupt" => "corrupt",
        "codevalanche_managed_model_lifecycle_busy"
        | "model_download_in_progress"
        | "orphan_model_busy"
        | "registry_model_busy"
        | "model_busy"
        | "lease_locked"
        | "leaseLocked"
        | "codevalanche_local_model_busy"
        | "model_store_locked"
        | "local_models_busy" => "busy",
        "disk_full" | "ENOSPC" | "local_models_disk_full" => "diskFull",
        "local_ai_runtime_settings_invalid"
        | "registry_source_not_gguf"
        | "codevalanche_managed_model_unknown"
        | "immutable_revision_required"
        | "engine_unsupported_media_type"
        | "engine_payload_too_large"
        | "codevalanche_local_model_incompatible"
        | "codevalanche_local_model_guardrail_refused"
        | "digest_missing"
        | "architecture_unsupported"
        | "download_size_exceeds_limit"
        | "download_address_forbidden"
        | "download_url_invalid"
        | "download_encoding_invalid"
        | "download_size_invalid"
        | "download_cancelled"
        | "runtime_pack_admission_refused"
        | "runtime_identity_missing"
        | "unknown_local_model"
        | "browse_op_unsupported"
        | "browse_repo_invalid"
        | "browse_file_invalid"
        | "browse_quant_invalid"
        | "browse_sha256_invalid"
        | "browse_launch_unreviewed"
        | "browse_size_invalid"
        | "browse_revision_invalid"
        | "browse_display_name_invalid"
        | "browse_architecture_unsupported"
        | "missing_codevalanche_engine_install_confirmation"
        | "missing_codevalanche_engine_uninstall_confirmation"
        | "missing_local_ai_model_download_confirmation"
        | "missing_local_ai_model_remove_confirmation"
        | "local_models_invalid" => "invalid",
        "local_models_failed" | "local_model_failed" | "storage_failed" | "publish_failed" => "failed",
        _ => return None,
    })
}
fn info(candidate: &Value, status: Option<u16>, fallback: Option<&str>) -> Value {
    let text = candidate.as_str().or_else(|| candidate["code"].as_str());
    let (code, key) = if let Some((code, key)) = text.and_then(|s| {
        if let Some(k) = known(s) {
            return Some((s.to_owned(), k));
        }
        let prefix = s.split(':').next().map(str::trim)?;
        if prefix != s {
            return known(prefix).map(|k| (prefix.to_owned(), k));
        }
        None
    }) {
        (code, key)
    } else if text.is_some_and(|s| {
        ["ENOSPC", "disk_full"].iter().any(|prefix| {
            s.strip_prefix(prefix).is_some_and(|tail| {
                tail.is_empty() || tail.starts_with(':') || tail.starts_with(char::is_whitespace)
            })
        }) || s == "There is not enough space on the disk. (os error 112)"
            || s.strip_prefix("insufficient disk space needed=")
                .and_then(|s| s.split_once(" free="))
                .is_some_and(|(needed, free)| {
                    !needed.is_empty()
                        && !free.is_empty()
                        && needed.bytes().all(|b| b.is_ascii_digit())
                        && free.bytes().all(|b| b.is_ascii_digit())
                })
    }) {
        ("local_models_disk_full".into(), "diskFull")
    } else {
        let key = fallback.unwrap_or(match status {
            Some(400) => "invalid",
            Some(404 | 502 | 503) => "unavailable",
            _ => "failed",
        });
        (
            if key == "failed" {
                "local_model_failed".into()
            } else {
                format!("local_models_{key}")
            },
            key,
        )
    };
    json!({"code":code,"area":"local-models","messageKey":format!("errors.localModels.{key}"),"retryable":(["busy","unavailable"].contains(&key))})
}
fn candidate<'a>(v: &'a Value, keys: &[&str]) -> &'a Value {
    for key in keys {
        if let Some(value) = v.get(*key).filter(|v| !v.is_null()) {
            return value;
        }
    }
    &Value::Null
}
pub(super) fn safe(input: &Value, status: Option<u16>) -> Value {
    if let Value::Array(values) = input {
        return Value::Array(values.iter().map(|v| safe(v, None)).collect());
    }
    let Some(fields) = input.as_object() else {
        return input.clone();
    };
    let failure = input["ok"] == false
        || input["status"] == "failed"
        || input["status"] == "error"
        || input["error"].as_str().is_some_and(|s| !s.is_empty());
    let diagnostic = failure
        || truthy(&input["error"])
        || input["available"] == false
        || input["status"] == "error"
        || input["status"] == "failed";
    let mut output = Value::Object(
        fields
            .iter()
            .map(|(key, value)| (key.clone(), safe(value, None)))
            .collect(),
    );
    if diagnostic {
        output.as_object_mut().unwrap().retain(|key, _| {
            ![
                "stack",
                "cause",
                "details",
                "diagnostics",
                "diagnosticmessage",
                "stderr",
                "stdout",
                "traceback",
                "apikey",
                "accesstoken",
                "refreshtoken",
                "authorization",
                "password",
                "secret",
            ]
            .contains(&key.to_ascii_lowercase().as_str())
        });
    }
    if failure {
        let meta = info(
            candidate(input, &["error", "code", "message"]),
            status,
            None,
        );
        let code = meta["code"].clone();
        if input["ok"] == false {
            output["ok"] = json!(false)
        }
        if input["ok"] == false || fields.contains_key("error") {
            output["error"] = code.clone()
        }
        output["errorInfo"] = meta;
        if fields.contains_key("code") {
            output["code"] = code.clone()
        }
        if input["message"].is_string() {
            output["message"] = code.clone()
        }
        if input["action"].is_object() {
            output["action"]["message"] = code;
        }
    }
    for key in ["recoveryReason", "blockedReason", "unavailableReason"] {
        if input[key].as_str().is_some_and(|s| !s.is_empty()) {
            output[key] = info(&input[key], None, None)["code"].clone();
        }
    }
    if input["available"] == false && input["reason"].as_str().is_some_and(|s| !s.is_empty()) {
        let meta = info(&input["reason"], None, Some("unavailable"));
        output["reason"] = meta["code"].clone();
        output["errorInfo"] = meta;
    }
    if input["error"].is_object() || input["error"].is_array() {
        let meta = info(&input["error"], None, None);
        output["error"] = json!({"code":meta["code"],"message":meta["code"],"errorInfo":meta});
    }
    if input["available"] == false && (input["message"].is_string() || input["code"].is_string()) {
        let meta = info(candidate(input, &["code", "message"]), None, None);
        if input["message"].is_string() {
            output["message"] = meta["code"].clone()
        }
        if fields.contains_key("code") {
            output["code"] = meta["code"].clone()
        }
        output["errorInfo"] = meta;
    }
    output
}
pub(super) fn response(response: crate::Response) -> crate::Response {
    match crate::json_compat::from_slice(&response.body) {
        Ok(value) => crate::Response::json(response.status, safe(&value, Some(response.status))),
        Err(_) => response,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_payload_preserves_specific_transfer_and_runtime_error_codes() {
        for (raw_error, expected_code, expected_key) in [
            ("download_http_403", "download_http_403", "errors.localModels.unavailable"),
            ("download_http_401: unauthorized", "download_http_401", "errors.localModels.unavailable"),
            ("digest_mismatch: expected aaa, computed bbb", "digest_mismatch", "errors.localModels.corrupt"),
            ("download_size_exceeds_limit", "download_size_exceeds_limit", "errors.localModels.invalid"),
            ("model_download_in_progress", "model_download_in_progress", "errors.localModels.busy"),
            ("runtime_pack_offline", "runtime_pack_offline", "errors.localModels.unavailable"),
        ] {
            let out = safe(&json!({"ok": false, "error": raw_error}), Some(409));
            assert_eq!(out["error"], json!(expected_code), "for {raw_error}: {out}");
            assert_eq!(out["errorInfo"]["code"], json!(expected_code), "for {raw_error}: {out}");
            assert_eq!(out["errorInfo"]["messageKey"], json!(expected_key), "for {raw_error}: {out}");
        }
        // Raw private paths / unknown internal diagnostics still scrub cleanly.
        let scrubbed = safe(&json!({"ok": false, "error": "C:\\Users\\secret\\model.gguf failed"}), Some(500));
        assert_eq!(scrubbed["error"], json!("local_model_failed"));
        assert_eq!(scrubbed["errorInfo"]["messageKey"], json!("errors.localModels.failed"));
    }
}

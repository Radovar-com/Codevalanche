//! Parsing and projecting the verifier's handoff output.

use super::*;

fn has_exact_keys(record: &Map<String, Value>, expected: &[&str]) -> bool {
    record.len() == expected.len() && expected.iter().all(|key| record.contains_key(*key))
}

fn strict_stdout_value(output: &ProcessOutput) -> Result<Value, &'static str> {
    if output.stdout.is_empty() || output.stdout.len() > MAX_HANDOFF_STDOUT_BYTES {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    let raw = std::str::from_utf8(&output.stdout).map_err(|_| HANDOFF_LINE_UNREADABLE)?;
    let line = raw.strip_suffix('\n').ok_or(HANDOFF_LINE_UNREADABLE)?;
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.is_empty() || line.contains(['\r', '\n']) {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    serde_json::from_str(line).map_err(|_| HANDOFF_LINE_UNREADABLE)
}

fn read_checks(value: &Value) -> Result<Map<String, Value>, &'static str> {
    let checks = value.as_object().ok_or(HANDOFF_LINE_UNREADABLE)?;
    let keys = [
        "size",
        "sha512",
        "manifest_binding",
        "version_anti_rollback",
        "authenticode",
    ];
    if !has_exact_keys(checks, &keys) {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    for key in keys {
        let Some(state) = checks.get(key).and_then(Value::as_str) else {
            return Err(HANDOFF_LINE_UNREADABLE);
        };
        // This shell has no unsigned-admission posture. Seeing the satellite's
        // legacy state means the wrong job or the wrong output reached us.
        if !matches!(state, "pass" | "fail" | "not_evaluated") {
            return Err(HANDOFF_LINE_UNREADABLE);
        }
    }
    Ok(checks.clone())
}

fn read_signer(value: Option<&Value>) -> Result<Value, &'static str> {
    let signer = value
        .and_then(Value::as_object)
        .ok_or(HANDOFF_LINE_UNREADABLE)?;
    if !has_exact_keys(signer, &["subject", "thumbprint"]) {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    let subject = signer
        .get("subject")
        .and_then(Value::as_str)
        .filter(|subject| {
            !subject.is_empty() && subject.len() <= 2_048 && !subject.contains(['\r', '\n'])
        })
        .ok_or(HANDOFF_LINE_UNREADABLE)?;
    let thumbprint = signer
        .get("thumbprint")
        .and_then(Value::as_str)
        .filter(|thumbprint| {
            thumbprint.len() == 40
                && thumbprint
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'A'..=b'F').contains(&byte))
        })
        .ok_or(HANDOFF_LINE_UNREADABLE)?;
    Ok(json!({ "subject": subject, "thumbprint": thumbprint }))
}

struct ParsedVerification {
    raw: Map<String, Value>,
    checks: Map<String, Value>,
    signer: Value,
}

fn read_verification(value: &Value) -> Result<ParsedVerification, &'static str> {
    let verification = value.as_object().ok_or(HANDOFF_LINE_UNREADABLE)?;
    let checks = read_checks(verification.get("checks").ok_or(HANDOFF_LINE_UNREADABLE)?)?;
    let verdict = verification
        .get("verdict")
        .and_then(Value::as_str)
        .ok_or(HANDOFF_LINE_UNREADABLE)?;
    match verdict {
        "admit" => {
            if !has_exact_keys(verification, &["verdict", "checks", "signer"])
                || checks.values().any(|state| state.as_str() != Some("pass"))
            {
                return Err(HANDOFF_LINE_UNREADABLE);
            }
        }
        "refuse" => {
            if !has_exact_keys(
                verification,
                &["verdict", "checks", "refusalCode", "detail", "signer"],
            ) {
                return Err(HANDOFF_LINE_UNREADABLE);
            }
            let code = verification
                .get("refusalCode")
                .and_then(Value::as_str)
                .ok_or(HANDOFF_LINE_UNREADABLE)?;
            if !matches!(
                code,
                "job_malformed"
                    | "package_unreadable"
                    | "size_mismatch"
                    | "sha512_mismatch"
                    | "manifest_binding_mismatch"
                    | "version_not_newer"
                    | "authenticode_unsigned"
                    | "authenticode_invalid"
                    | "signer_policy_unsatisfied"
            ) {
                return Err(HANDOFF_LINE_UNREADABLE);
            }
            let detail = verification
                .get("detail")
                .and_then(Value::as_str)
                .filter(|detail| {
                    !detail.is_empty() && detail.len() <= 2_048 && !detail.contains(['\r', '\n'])
                })
                .ok_or(HANDOFF_LINE_UNREADABLE)?;
            let _ = detail;
        }
        _ => return Err(HANDOFF_LINE_UNREADABLE),
    }
    let signer = read_signer(verification.get("signer"))?;
    Ok(ParsedVerification {
        raw: verification.clone(),
        checks,
        signer,
    })
}

fn read_identity(value: &Value, expected_size: u64) -> Result<Value, &'static str> {
    let identity = value.as_object().ok_or(HANDOFF_LINE_UNREADABLE)?;
    if !has_exact_keys(
        identity,
        &[
            "volumeSerialNumber",
            "fileId",
            "sizeBytes",
            "linkCount",
            "attributes",
        ],
    ) {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    let is_hex_identity = |key: &str| {
        identity
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| {
                value.len() == 16
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'A'..=b'F').contains(&byte))
            })
    };
    let size = identity
        .get("sizeBytes")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let attributes = identity
        .get("attributes")
        .and_then(Value::as_u64)
        .unwrap_or(u64::MAX);
    if !is_hex_identity("volumeSerialNumber")
        || !is_hex_identity("fileId")
        || size == 0
        || size > 9_007_199_254_740_991
        || size != expected_size
        || identity.get("linkCount").and_then(Value::as_u64) != Some(1)
        || attributes > u32::MAX as u64
        || attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    Ok(value.clone())
}

fn project_verification(
    verification: &Map<String, Value>,
    checks: Map<String, Value>,
    signer: Value,
    rollback: bool,
    verifier_path: &Path,
) -> Result<Value, &'static str> {
    let verdict = verification.get("verdict").and_then(Value::as_str);
    if rollback {
        if verdict != Some("refuse")
            || verification.get("refusalCode").and_then(Value::as_str) != Some("version_not_newer")
            || checks.get("size").and_then(Value::as_str) != Some("pass")
            || checks.get("sha512").and_then(Value::as_str) != Some("pass")
            || checks.get("manifest_binding").and_then(Value::as_str) != Some("pass")
            || checks.get("version_anti_rollback").and_then(Value::as_str) != Some("fail")
            || checks.get("authenticode").and_then(Value::as_str) != Some("pass")
        {
            return Err(HANDOFF_REFUSED);
        }
        return Ok(json!({
            "state": "refused",
            "armed": true,
            "ok": false,
            "reason": "rust_gate_refused",
            "detail": verification.get("detail").cloned().unwrap_or(Value::Null),
            "exeSource": "packaged",
            "exePath": verifier_path.to_string_lossy(),
            "signerPolicyMode": "pinned-sha256",
            "refusalCode": "version_not_newer",
            "checks": checks,
            "signer": signer,
            "exitCode": 1,
        }));
    }
    if verdict != Some("admit") || checks.values().any(|state| state.as_str() != Some("pass")) {
        return Err(HANDOFF_REFUSED);
    }
    Ok(json!({
        "state": "admitted",
        "armed": true,
        "ok": true,
        "reason": "rust_gate_admitted",
        "detail": "all five checks answered; authenticode: pass",
        "exeSource": "packaged",
        "exePath": verifier_path.to_string_lossy(),
        "signerPolicyMode": "pinned-sha256",
        "refusalCode": Value::Null,
        "checks": checks,
        "signer": signer,
        "exitCode": 0,
    }))
}

pub fn parse_handoff_output(
    output: &ProcessOutput,
    expected_action: HandoffAction,
    expected_size: u64,
    rollback: bool,
    verifier_path: &Path,
) -> Result<NativeHandoffOutcome, &'static str> {
    let value = strict_stdout_value(output)?;
    let top = value.as_object().ok_or(HANDOFF_LINE_UNREADABLE)?;
    if !has_exact_keys(top, &["verification", "handoff"]) {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    let verification = read_verification(top.get("verification").ok_or(HANDOFF_LINE_UNREADABLE)?)?;
    let handoff = top
        .get("handoff")
        .and_then(Value::as_object)
        .ok_or(HANDOFF_LINE_UNREADABLE)?;
    if handoff.get("action").and_then(Value::as_str) != Some(expected_action.as_str()) {
        return Err(HANDOFF_LINE_UNREADABLE);
    }
    match handoff.get("status").and_then(Value::as_str) {
        Some("spawned") => {
            if output.exit_code != Some(0)
                || !has_exact_keys(handoff, &["status", "action", "identity", "processId"])
            {
                return Err(HANDOFF_LINE_UNREADABLE);
            }
            let identity = read_identity(
                handoff.get("identity").ok_or(HANDOFF_LINE_UNREADABLE)?,
                expected_size,
            )?;
            let process_id = handoff
                .get("processId")
                .and_then(Value::as_u64)
                .filter(|pid| *pid > 0 && *pid <= u32::MAX as u64)
                .ok_or(HANDOFF_LINE_UNREADABLE)? as u32;
            let updater_verification = project_verification(
                &verification.raw,
                verification.checks,
                verification.signer,
                rollback,
                verifier_path,
            )?;
            Ok(NativeHandoffOutcome::Spawned(SpawnedHandoff {
                updater_verification,
                identity,
                process_id,
            }))
        }
        Some(status @ ("pending" | "refused")) => {
            if output.exit_code != Some(1)
                || !has_exact_keys(handoff, &["status", "action", "error"])
            {
                return Err(HANDOFF_LINE_UNREADABLE);
            }
            let error = handoff
                .get("error")
                .and_then(Value::as_str)
                .ok_or(HANDOFF_LINE_UNREADABLE)?;
            if status == "pending" {
                return (error == "handoff_pending")
                    .then_some(NativeHandoffOutcome::Pending)
                    .ok_or(HANDOFF_LINE_UNREADABLE);
            }
            if !matches!(
                error,
                "installer_name_untrusted"
                    | "package_identity_untrusted"
                    | "verification_refused"
                    | "elevation_required"
                    | "elevation_cancelled"
                    | "process_image_mismatch"
                    | "handoff_process_creation_failed"
                    | "handoff_receipt_write_failed"
                    | "handoff_receipt_unreadable"
                    | "handoff_receipt_identity_mismatch"
                    | "handoff_process_image_unverified"
            ) {
                return Err(HANDOFF_LINE_UNREADABLE);
            }
            Ok(NativeHandoffOutcome::Refused(error.to_owned()))
        }
        _ => Err(HANDOFF_LINE_UNREADABLE),
    }
}

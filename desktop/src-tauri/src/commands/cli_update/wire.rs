//! Wire checks shared by the CLI publisher and command adapter. No update authority.
use super::super::validation::{exact_object, Checked, Refusal};
use serde_json::Value;

pub const PROGRESS_SCHEMA: &str = "codevalanche.desktop.cli-update-progress@2";
pub const ROUTE_SCHEMA: &str = "codevalanche.desktop.cli-update-route@2";
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

pub fn is_version_token(value: &str) -> bool {
    if value.len() > 128 {
        return false;
    }
    let (without_build, build) = value
        .split_once('+')
        .map_or((value, None), |(a, b)| (a, Some(b)));
    let (core, prerelease) = without_build
        .split_once('-')
        .map_or((without_build, None), |(a, b)| (a, Some(b)));
    let suffix = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    };
    if build.is_some_and(|v| !suffix(v)) || prerelease.is_some_and(|v| !suffix(v)) {
        return false;
    }
    let parts: Vec<_> = core.split('.').collect();
    parts.len() >= 2
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

pub fn is_error_code(value: &str) -> bool {
    // The TS owner's /iu ASCII class also admits Kelvin sign and long s.
    // Its quantifier counts characters; validation preserves the original text.
    !value.is_empty()
        && value.chars().take(161).count() <= 160
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-' | '\u{212a}' | '\u{017f}'))
}

pub fn validate_progress(frame: &Value) -> Checked<()> {
    let invalid = "cli_update_frame_invalid";
    let object = exact_object(
        frame,
        &[
            "schema",
            "cliId",
            "operationId",
            "sequence",
            "phase",
            "routeKind",
            "beforeVersion",
            "afterVersion",
            "pendingRestart",
            "error",
            "updatedAt",
        ],
        &[],
        invalid,
    )?;
    let text = |key: &str| object.get(key).and_then(Value::as_str);
    let number = |key: &str| object.get(key).and_then(Value::as_f64);
    let nullable = |key: &str, check: fn(&str) -> bool| {
        object.get(key) == Some(&Value::Null) || text(key).is_some_and(check)
    };
    let operation = text("operationId").is_some_and(|v| {
        !v.is_empty()
            && v.len() <= 128
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
    });
    let sequence =
        number("sequence").is_some_and(|n| (1.0..=MAX_SAFE).contains(&n) && n.fract() == 0.0);
    let timestamp =
        number("updatedAt").is_some_and(|n| n.is_finite() && (0.0..=MAX_SAFE).contains(&n));
    if text("schema") != Some(PROGRESS_SCHEMA)
        || !operation
        || !sequence
        || !timestamp
        || !nullable("beforeVersion", is_version_token)
        || !nullable("afterVersion", is_version_token)
        || !nullable("error", is_error_code)
        || object
            .get("pendingRestart")
            .and_then(Value::as_bool)
            .is_none()
    {
        return Err(Refusal(invalid));
    }
    Ok(())
}

pub fn validate_result_fields(response: &Value, outcome: &str) -> Checked<()> {
    let invalid = "cli_update_response_invalid";
    let fields: &[&str] = if outcome == "pending_restart" {
        &[
            "ok",
            "outcome",
            "cliId",
            "routeKind",
            "pendingRestart",
            "stagedVersion",
        ]
    } else {
        &[
            "ok",
            "outcome",
            "cliId",
            "routeKind",
            "beforeVersion",
            "afterVersion",
            "pendingRestart",
        ]
    };
    let object = exact_object(response, fields, &[], invalid)?;
    let version = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(is_version_token)
    };
    let valid = if outcome == "pending_restart" {
        version("stagedVersion")
    } else {
        version("afterVersion")
            && (if outcome == "installed" {
                object.get("beforeVersion") == Some(&Value::Null)
            } else {
                version("beforeVersion")
            })
    };
    if valid {
        Ok(())
    } else {
        Err(Refusal(invalid))
    }
}

pub fn validate_failure(response: &Value, state: bool) -> Checked<()> {
    let invalid = "cli_update_response_invalid";
    let object = exact_object(response, &["ok", "error"], &[], invalid)?;
    if object.get("ok") == Some(&Value::Bool(false))
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|code| {
                if state {
                    code == "unauthorized_sender"
                } else {
                    is_error_code(code)
                }
            })
    {
        Ok(())
    } else {
        Err(Refusal(invalid))
    }
}

/// Same document shape as the TS owner; identity, filesystem and version
/// authority remain in normalize_route_snapshot and the execution recheck.
pub fn validate_route_document(route: &Value) -> bool {
    let invalid = "cli_update_not_runnable";
    let unavailable = route.get("kind").and_then(Value::as_str) == Some("unavailable");
    let fields: &[&str] = if unavailable {
        &[
            "schema",
            "kind",
            "cliId",
            "routeId",
            "fingerprint",
            "selectedExecutable",
            "reason",
            "evidence",
        ]
    } else {
        &[
            "schema",
            "kind",
            "cliId",
            "routeId",
            "fingerprint",
            "selectedExecutable",
            "evidence",
        ]
    };
    let Ok(object) = exact_object(route, fields, &[], invalid) else {
        return false;
    };
    let text = |key: &str| object.get(key).and_then(Value::as_str);
    if text("schema") != Some(ROUTE_SCHEMA)
        || text("routeId").is_none()
        || text("fingerprint").is_none()
    {
        return false;
    }
    let Ok(selected) = exact_object(
        &object["selectedExecutable"],
        &["path", "version"],
        &[],
        invalid,
    ) else {
        return false;
    };
    if !["path", "version"]
        .iter()
        .all(|key| selected[*key].is_null() || selected[*key].is_string())
    {
        return false;
    }
    let evidence = &object["evidence"];
    let check = |fields: &[&str], strings: &[&str]| {
        exact_object(evidence, fields, &[], invalid).is_ok()
            && strings
                .iter()
                .all(|key| evidence.get(*key).is_some_and(Value::is_string))
    };
    match text("kind") {
        Some("claude_native_self_update") => {
            text("cliId") == Some("claude")
                && check(
                    &[
                        "kind",
                        "officialInstallPath",
                        "canonicalExecutablePath",
                        "filesystemEntry",
                        "symbolicLink",
                    ],
                    &["officialInstallPath", "canonicalExecutablePath"],
                )
                && evidence["kind"] == "claude_native_install"
                && evidence["filesystemEntry"] == "regular_file"
                && evidence["symbolicLink"] == false
        }
        Some("codex_release_update") => {
            text("cliId") == Some("codex")
                && check(
                    &[
                        "kind",
                        "canonicalExecutablePath",
                        "filesystemEntry",
                        "symbolicLink",
                    ],
                    &["canonicalExecutablePath"],
                )
                && evidence["kind"] == "codex_release_install"
                && evidence["filesystemEntry"] == "regular_file"
                && evidence["symbolicLink"] == false
        }
        Some("codevalanche_release") => {
            text("cliId") == Some("codex")
                && check(
                    &[
                        "kind",
                        "canonicalExecutablePath",
                        "pinnedCodexVersion",
                        "codevalancheVersion",
                        "applicationUpdateAuthority",
                        "immediateCliReplacement",
                    ],
                    &[
                        "canonicalExecutablePath",
                        "pinnedCodexVersion",
                        "codevalancheVersion",
                    ],
                )
                && evidence["kind"] == "codevalanche_bundled_codex"
                && evidence["applicationUpdateAuthority"] == "codevalanche_application_release"
                && evidence["immediateCliReplacement"] == false
        }
        Some("unavailable") => {
            matches!(text("cliId"), Some("claude" | "gemini" | "kimi" | "codex"))
                && matches!(
                    text("reason"),
                    Some(
                        "not_installed"
                            | "no_verified_update_authority"
                            | "unmanaged_install"
                            | "filesystem_evidence_missing"
                            | "package_prefix_unverified"
                            | "package_manifest_invalid"
                            | "package_bin_invalid"
                            | "ownership_escape"
                            | "ownership_mismatch"
                            | "executable_path_mismatch"
                            | "version_mismatch"
                            | "qualification_route_mismatch"
                            | "route_fingerprint_invalid"
                            | "legacy_unverified"
                            | "unsupported_platform"
                    )
                )
                && check(&["kind", "detail"], &["detail"])
                && evidence["kind"] == "refusal"
        }
        _ => false,
    }
}

//! Tauri command adapters for the six software-update methods.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts`.
//! Injected authority: `staged-install.cjs` and `software-update.cjs`, which own
//! the staged-installer handoff and the Rust updater verification gate.
//!
//! The security property this adapter keeps: ONLY A VERSION crosses the bridge.
//! The renderer has no way to name a file, so it cannot ask the host to open or
//! execute an arbitrary path — the host re-resolves and re-verifies before it
//! acts. An adapter that accepted a path here would hand back exactly the
//! primitive the version-only design removed.
//!
//! On the way out it refuses a success that was not admitted by the Rust gate:
//! an install receipt whose verification says "refused" must never read as a
//! successful install. There is no rollback method (owner, 11 Oct 2026: no
//! revert anywhere); the installer's own recovery after a failed install stays
//! inside the handoff and never crosses this bridge.

use serde_json::Value;

use super::validation::{empty_request, exact_object, Checked, Refusal};

pub const PATHS: &[&str] = &[
    "updates.getState",
    "updates.installAndRestart",
    "updates.installOnQuit",
    "updates.observeRestart",
    "updates.onEvent",
    "updates.openStagedInstaller",
];

const REQUEST_INVALID: &str = "update_request_invalid";
const RESULT_INVALID: &str = "update_result_invalid";
const MAX_VERSION: usize = 64;
// RESTART_ACTIVITY_SCHEMA, MAX_ERROR, MAX_DETAIL, MAX_PATH: read from the TypeScript contract.
include!("update_wire_constants.generated.rs");
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const FILE_ATTRIBUTE_REPARSE_POINT: u64 = 0x400;

pub trait UpdateAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

/// The version token the feed and the installed clients already agree on.
fn is_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_VERSION
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-'))
}

fn version_field(object: &serde_json::Map<String, Value>) -> Checked<&str> {
    match object.get("version").and_then(Value::as_str) {
        Some(version) if is_version(version) => Ok(version),
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

fn has_exact_keys(object: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
}

fn is_hex(value: &str, length: usize, uppercase: bool) -> bool {
    value.len() == length
        && value.bytes().all(|byte| {
            byte.is_ascii_digit()
                || if uppercase {
                    (b'A'..=b'F').contains(&byte)
                } else {
                    (b'a'..=b'f').contains(&byte)
                }
        })
}

fn is_bounded_text(value: &str, max_utf16_units: usize) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= max_utf16_units
        && !value.bytes().any(|byte| matches!(byte, b'\r' | b'\n' | 0))
}

fn is_error(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ERROR
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_:-".contains(&byte)
        })
}

fn safe_integer(value: &Value, maximum: u64) -> Option<u64> {
    if let Some(value) = value.as_u64().filter(|value| *value <= maximum) {
        return Some(value);
    }
    let value = value.as_f64()?;
    (value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= maximum as f64)
        .then_some(value as u64)
}

fn valid_simple_failure(object: &serde_json::Map<String, Value>) -> bool {
    has_exact_keys(object, &["ok", "error"])
        && object.get("ok").and_then(Value::as_bool) == Some(false)
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(is_error)
}

fn valid_restart_observation(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    has_exact_keys(
        object,
        &[
            "schema",
            "nonce",
            "fingerprint",
            "version",
            "rollback",
            "activeTaskCount",
            "observedAtMs",
        ],
    ) && object.get("schema").and_then(Value::as_str)
        == Some(RESTART_ACTIVITY_SCHEMA)
        && object
            .get("nonce")
            .and_then(Value::as_str)
            .is_some_and(|value| is_hex(value, 48, false))
        && object
            .get("fingerprint")
            .and_then(Value::as_str)
            .is_some_and(|value| is_hex(value, 64, false))
        && object
            .get("version")
            .and_then(Value::as_str)
            .is_some_and(is_version)
        && object.get("rollback").and_then(Value::as_bool).is_some()
        && object
            .get("activeTaskCount")
            .and_then(|value| safe_integer(value, JS_MAX_SAFE_INTEGER))
            .is_some()
        && object
            .get("observedAtMs")
            .and_then(|value| safe_integer(value, JS_MAX_SAFE_INTEGER))
            .is_some()
}

fn valid_checks(value: &Value, anti_rollback: &str) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    has_exact_keys(
        object,
        &[
            "size",
            "sha512",
            "manifest_binding",
            "version_anti_rollback",
            "authenticode",
        ],
    ) && object.get("size").and_then(Value::as_str) == Some("pass")
        && object.get("sha512").and_then(Value::as_str) == Some("pass")
        && object.get("manifest_binding").and_then(Value::as_str) == Some("pass")
        && object.get("version_anti_rollback").and_then(Value::as_str) == Some(anti_rollback)
        && object.get("authenticode").and_then(Value::as_str) == Some("pass")
}

fn valid_signer(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    has_exact_keys(object, &["subject", "thumbprint"])
        && object
            .get("subject")
            .and_then(Value::as_str)
            .is_some_and(|value| is_bounded_text(value, MAX_DETAIL))
        && object
            .get("thumbprint")
            .and_then(Value::as_str)
            .is_some_and(|value| is_hex(value, 40, true))
}

fn valid_verification(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if !has_exact_keys(
        object,
        &[
            "state",
            "armed",
            "ok",
            "reason",
            "detail",
            "exeSource",
            "exePath",
            "signerPolicyMode",
            "refusalCode",
            "checks",
            "signer",
            "exitCode",
        ],
    ) || object.get("armed").and_then(Value::as_bool) != Some(true)
        || object.get("exeSource").and_then(Value::as_str) != Some("packaged")
        || object.get("signerPolicyMode").and_then(Value::as_str) != Some("pinned-sha256")
        || !object
            .get("detail")
            .and_then(Value::as_str)
            .is_some_and(|value| is_bounded_text(value, MAX_DETAIL))
        || !object
            .get("exePath")
            .and_then(Value::as_str)
            .is_some_and(|value| is_bounded_text(value, MAX_PATH))
        || !object.get("signer").is_some_and(valid_signer)
    {
        return false;
    }
    object.get("state").and_then(Value::as_str) == Some("admitted")
        && object.get("ok").and_then(Value::as_bool) == Some(true)
        && object.get("reason").and_then(Value::as_str) == Some("rust_gate_admitted")
        && object.get("refusalCode") == Some(&Value::Null)
        && object
            .get("checks")
            .is_some_and(|checks| valid_checks(checks, "pass"))
        && object
            .get("exitCode")
            .and_then(|value| safe_integer(value, JS_MAX_SAFE_INTEGER))
            == Some(0)
}

fn valid_handoff_identity(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    has_exact_keys(
        object,
        &[
            "volumeSerialNumber",
            "fileId",
            "sizeBytes",
            "linkCount",
            "attributes",
        ],
    ) && object
        .get("volumeSerialNumber")
        .and_then(Value::as_str)
        .is_some_and(|value| is_hex(value, 16, true))
        && object
            .get("fileId")
            .and_then(Value::as_str)
            .is_some_and(|value| is_hex(value, 16, true))
        && object
            .get("sizeBytes")
            .and_then(|value| safe_integer(value, JS_MAX_SAFE_INTEGER))
            .is_some_and(|value| value > 0)
        && object
            .get("linkCount")
            .and_then(|value| safe_integer(value, JS_MAX_SAFE_INTEGER))
            == Some(1)
        && object
            .get("attributes")
            .and_then(|value| safe_integer(value, u32::MAX as u64))
            .is_some_and(|attributes| attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0)
}

// Lot G — G3 (RS-02): the verification the unsigned dev handoff reports
// (`update_handoff.rs`, `open_unsigned_dev` / `install_unsigned_dev_with_spawn`):
// size and SHA-512 re-read from the staged file and matched to the dev feed;
// Authenticode is not evaluated because there is no publisher to pin.
fn valid_unsigned_dev_verification(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    has_exact_keys(object, &["mode", "checks", "detail"])
        && object.get("mode").and_then(Value::as_str) == Some("sha512_unsigned_dev")
        && object
            .get("checks")
            .and_then(Value::as_object)
            .is_some_and(|checks| {
                has_exact_keys(checks, &["size", "sha512", "authenticode"])
                    && checks.get("size").and_then(Value::as_str) == Some("pass")
                    && checks.get("sha512").and_then(Value::as_str) == Some("pass")
                    && checks.get("authenticode").and_then(Value::as_str) == Some("not_evaluated")
            })
        && object
            .get("detail")
            .and_then(Value::as_str)
            .is_some_and(|value| is_bounded_text(value, MAX_DETAIL))
}

fn valid_handoff_success(
    path: &str,
    object: &serde_json::Map<String, Value>,
    signer_pins: bool,
) -> bool {
    let open = path == "updates.openStagedInstaller";
    let exact_top_level = if open && !object.contains_key("audited") {
        has_exact_keys(
            object,
            &[
                "ok",
                "version",
                "updaterVerification",
                "handoffIdentity",
                "processId",
            ],
        )
    } else {
        has_exact_keys(
            object,
            &[
                "ok",
                "version",
                "audited",
                "updaterVerification",
                "handoffIdentity",
                "processId",
            ],
        ) && if open {
            object.get("audited").and_then(Value::as_bool) == Some(false)
        } else {
            object.get("audited").and_then(Value::as_bool).is_some()
        }
    };
    if !exact_top_level
        || object.get("ok").and_then(Value::as_bool) != Some(true)
        || !object
            .get("version")
            .and_then(Value::as_str)
            .is_some_and(is_version)
        || !object
            .get("processId")
            .and_then(|value| safe_integer(value, u32::MAX as u64))
            .is_some_and(|pid| pid > 0)
    {
        return false;
    }
    let verification = object.get("updaterVerification").unwrap_or(&Value::Null);
    let identity = object.get("handoffIdentity").unwrap_or(&Value::Null);
    // Lot G — G3 (RS-02): a shell with no signer pins can only hand off an
    // unsigned dev installer, which has no handoff identity. Accepted for that
    // shell alone.
    if !signer_pins && identity.is_null() {
        return valid_unsigned_dev_verification(verification);
    }
    if !valid_handoff_identity(identity) {
        return false;
    }
    valid_verification(verification)
}

fn valid_restart_observation_response(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok").and_then(Value::as_bool) == Some(true) {
        return has_exact_keys(object, &["ok", "observation"])
            && object
                .get("observation")
                .is_some_and(valid_restart_observation);
    }
    has_exact_keys(object, &["ok", "error", "observation"])
        && object.get("ok").and_then(Value::as_bool) == Some(false)
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(is_error)
        // Lot G — G3 (RS-02): a freeze refusal whose activity snapshot could
        // not be read carries `observation: null` (`authorities/update.rs`,
        // `install_with_consent`); its own code still reaches the Studio.
        && object
            .get("observation")
            .is_some_and(|observation| observation.is_null() || valid_restart_observation(observation))
}

/// The restart-activity acknowledgement, when the caller carries one.
///
/// Its binding is what stops an acknowledgement observed for one version from
/// authorising a restart into another: the fields must match the request.
fn validate_acknowledgement(
    object: &serde_json::Map<String, Value>,
    version: &str,
    rollback: bool,
) -> Checked<()> {
    let Some(acknowledgement) = object.get("acknowledgement") else {
        return Ok(());
    };
    let Some(record) = acknowledgement.as_object() else {
        return Err(Refusal(REQUEST_INVALID));
    };
    if record.get("schema").and_then(Value::as_str)
        != Some(RESTART_ACTIVITY_SCHEMA)
    {
        return Err(Refusal(REQUEST_INVALID));
    }
    if record.get("version").and_then(Value::as_str) != Some(version) {
        return Err(Refusal(REQUEST_INVALID));
    }
    if record.get("rollback").and_then(Value::as_bool) != Some(rollback) {
        return Err(Refusal(REQUEST_INVALID));
    }
    Ok(())
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "updates.getState" | "updates.onEvent" => {
            empty_request(request, REQUEST_INVALID)
        }
        "updates.openStagedInstaller" => {
            let object = exact_object(request, &["version"], &[], REQUEST_INVALID)?;
            version_field(object)?;
            Ok(())
        }
        "updates.observeRestart" => {
            let object = exact_object(
                request,
                &["operation", "version", "rollback"],
                &[],
                REQUEST_INVALID,
            )?;
            if object.get("operation").and_then(Value::as_str) != Some("observe") {
                return Err(Refusal(REQUEST_INVALID));
            }
            version_field(object)?;
            if object.get("rollback").and_then(Value::as_bool).is_none() {
                return Err(Refusal(REQUEST_INVALID));
            }
            Ok(())
        }
        "updates.installAndRestart" => {
            let object =
                exact_object(request, &["version"], &["acknowledgement"], REQUEST_INVALID)?;
            let version = version_field(object)?;
            validate_acknowledgement(object, version, false)
        }
        // Owner, 10 Oct 2026: the version, and only the literal `true` when the
        // person chose Quit over running work. Never a path, never a flag. Or
        // `check: true` (could it install at quit?), or the code of the reason
        // the quit gate armed nothing, for main.log (live bug #38).
        "updates.installOnQuit" => {
            if request.get("skipped").is_some() {
                let object = exact_object(request, &["skipped"], &[], REQUEST_INVALID)?;
                let reason = object.get("skipped").and_then(Value::as_str);
                return reason.filter(|reason| is_error(reason)).map(|_| ()).ok_or(Refusal(REQUEST_INVALID));
            }
            let object = exact_object(request, &["version"], &["quitConfirmed", "check"], REQUEST_INVALID)?;
            version_field(object)?;
            match (object.get("quitConfirmed"), object.get("check")) {
                (None | Some(Value::Bool(true)), None) | (None, Some(Value::Bool(true))) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

// Lot G — G3 (RS-02): whether this shell embeds a release signer. Without one
// (every build today, `update_publisher::embedded_publisher_pins`), the handoff
// authority takes only the unsigned dev path. Invalid pins never get this far:
// the boot refuses them (`bootstrap.rs`), and they count as pins here.
fn build_has_signer_pins() -> bool {
    !matches!(crate::update_publisher::embedded_publisher_pins(), Ok(None))
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    validate_response_for(path, response, build_has_signer_pins())
}

/// The gatekeeper for a shell with (`true`) or without signer pins.
pub(crate) fn validate_response_for(
    path: &str,
    response: &Value,
    signer_pins: bool,
) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    if path == "updates.installOnQuit" {
        // An arm is a promise for later, never a receipt: no process id, no
        // verification claim, only the exact version it armed.
        let answer = |flag: &str| {
            has_exact_keys(object, &["ok", "version", flag])
                && object.get("ok").and_then(Value::as_bool) == Some(true)
                && object.get(flag).and_then(Value::as_bool) == Some(true)
                && object.get("version").and_then(Value::as_str).is_some_and(is_version)
        };
        return (answer("armed") || answer("available") || valid_simple_failure(object))
            .then_some(())
            .ok_or(Refusal(RESULT_INVALID));
    }
    if !matches!(
        path,
        "updates.installAndRestart" | "updates.openStagedInstaller"
    ) {
        return Ok(());
    }
    let valid = valid_simple_failure(object)
        || (path != "updates.openStagedInstaller" && valid_restart_observation_response(object))
        || valid_handoff_success(path, object, signer_pins);
    valid.then_some(()).ok_or(Refusal(RESULT_INVALID))
}

pub fn dispatch<A: UpdateAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    match validate_response(path, &response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl UpdateAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn checks(anti_rollback: &str) -> Value {
        json!({
            "size": "pass",
            "sha512": "pass",
            "manifest_binding": "pass",
            "version_anti_rollback": anti_rollback,
            "authenticode": "pass"
        })
    }

    fn admitted() -> Value {
        json!({
            "ok": true,
            "version": "0.2.0",
            "audited": true,
            "updaterVerification": {
                "state": "admitted", "armed": true, "ok": true,
                "detail": "all five checks answered; authenticode: pass",
                "reason": "rust_gate_admitted", "refusalCode": Value::Null,
                "exeSource": "packaged", "exePath": r"C:\native\codevalanche-updater-verification.exe",
                "signerPolicyMode": "pinned-sha256",
                "checks": checks("pass"),
                "signer": { "subject": "CN=Codevalanche Release", "thumbprint": "A".repeat(40) },
                "exitCode": 0
            },
            "handoffIdentity": {
                "volumeSerialNumber": "0123456789ABCDEF", "fileId": "FEDCBA9876543210",
                "sizeBytes": 123, "linkCount": 1, "attributes": 32
            },
            "processId": 4242
        })
    }

    #[test]
    fn the_adapter_covers_all_six_update_methods() {
        // Owner, 11 Oct 2026: no rollbackInfo, no rollbackInstall.
        assert_eq!(PATHS.len(), 6);
    }

    // Owner, 10 Oct 2026: the quit gate arms the install for when the app has
    // quit. Only the version crosses, plus the literal answer that the person
    // chose Quit over running work.
    #[test]
    fn owner_20261010_install_on_quit_crosses_only_a_version_and_the_quit_answer() {
        assert!(PATHS.contains(&"updates.installOnQuit"));
        assert!(validate_request("updates.installOnQuit", &json!({ "version": "0.2.0" })).is_ok());
        for valid in [
            json!({ "version": "0.2.0", "quitConfirmed": true }),
            json!({ "version": "0.2.0", "check": true }),
            json!({ "skipped": "automatic_off" }),
        ] {
            assert!(validate_request("updates.installOnQuit", &valid).is_ok(), "refused {valid}");
        }
        for hostile in [
            json!({ "version": "0.2.0", "check": false }),
            json!({ "version": "0.2.0", "check": true, "quitConfirmed": true }),
            json!({ "skipped": "Not A Code" }),
            json!({ "skipped": "automatic_off", "version": "0.2.0" }),
            json!({ "version": "0.2.0", "quitConfirmed": false }),
            json!({ "version": "0.2.0", "quitConfirmed": "yes" }),
            json!({ "version": "0.2.0", "installerPath": "C:\\evil.exe" }),
            json!({ "version": "../0.2.0" }),
            json!({}),
            Value::Null,
        ] {
            assert!(
                validate_request("updates.installOnQuit", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn owner_20261010_install_on_quit_answers_only_an_exact_arm_or_a_refusal() {
        for signer_pins in [false, true] {
            for valid in [
                json!({ "ok": true, "version": "0.2.0", "armed": true }),
                json!({ "ok": true, "version": "0.2.0", "available": true }),
                json!({ "ok": false, "error": "update_install_on_quit_activity_running" }),
            ] {
                assert_eq!(
                    validate_response_for("updates.installOnQuit", &valid, signer_pins),
                    Ok(()),
                    "refused {valid}"
                );
            }
            for hostile in [
                json!({ "ok": true, "version": "0.2.0" }),
                json!({ "ok": true, "version": "0.2.0", "armed": false }),
                json!({ "ok": true, "version": "0.2.0", "armed": true, "processId": 4242 }),
                json!({ "ok": true, "version": "0.2.0", "available": false }),
                json!({ "ok": true, "version": "0.2.0", "armed": true, "available": true }),
                json!({ "ok": true, "version": "../0.2.0", "armed": true }),
                json!({ "ok": false, "error": "Not A Code" }),
            ] {
                assert!(
                    validate_response_for("updates.installOnQuit", &hostile, signer_pins).is_err(),
                    "accepted {hostile}"
                );
            }
        }
    }

    #[test]
    fn only_a_version_crosses_the_bridge() {
        assert!(validate_request(
            "updates.openStagedInstaller",
            &json!({ "version": "0.2.0" })
        )
        .is_ok());
        for hostile in [
            // the primitive the version-only design exists to remove
            json!({ "version": "0.2.0", "installerPath": "C:\\evil.exe" }),
            json!({ "version": "0.2.0", "path": "C:\\evil.exe" }),
            json!({ "version": "../0.2.0" }),
            json!({ "version": "" }),
            json!({ "version": "v 0.2.0" }),
            json!({}),
        ] {
            assert!(
                validate_request("updates.openStagedInstaller", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn an_acknowledgement_must_be_bound_to_its_own_request() {
        let acknowledgement = |version: &str, rollback: bool| {
            json!({
                "schema": "codevalanche.update-restart-activity@1",
                "version": version,
                "rollback": rollback
            })
        };
        assert!(validate_request(
            "updates.installAndRestart",
            &json!({ "version": "0.2.0", "acknowledgement": acknowledgement("0.2.0", false) })
        )
        .is_ok());
        // An acknowledgement observed for another version, or for a rollback,
        // must not authorise this restart.
        for hostile in [
            json!({ "version": "0.2.0", "acknowledgement": acknowledgement("0.1.9", false) }),
            json!({ "version": "0.2.0", "acknowledgement": acknowledgement("0.2.0", true) }),
            json!({ "version": "0.2.0", "acknowledgement": { "version": "0.2.0", "rollback": false } }),
        ] {
            assert!(
                validate_request("updates.installAndRestart", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
        // There is no rollback door to carry a rollback acknowledgement.
        assert!(validate_request(
            "updates.rollbackInstall",
            &json!({ "version": "0.1.9", "rollback": true, "acknowledgement": acknowledgement("0.1.9", true) })
        )
        .is_err());
        assert!(validate_request("updates.rollbackInfo", &Value::Null).is_err());
        assert!(validate_request(
            "updates.observeRestart",
            &json!({ "operation": "observe", "version": "0.2.0", "rollback": false })
        )
        .is_ok());
        assert!(validate_request(
            "updates.observeRestart",
            &json!({ "operation": "install", "version": "0.2.0", "rollback": false })
        )
        .is_err());
    }

    #[test]
    fn a_success_the_rust_gate_did_not_admit_is_refused() {
        let request = json!({ "version": "0.2.0" });
        assert_eq!(
            dispatch(
                &StubAuthority(admitted()),
                "updates.installAndRestart",
                &request
            ),
            admitted()
        );
        for mutation in [
            json!({ "state": "refused", "armed": true, "ok": false, "refusalCode": "signature_invalid",
                    "checks": checks("pass"), "exitCode": 1 }),
            json!({ "state": "admitted", "armed": false, "ok": true, "refusalCode": Value::Null,
                    "checks": checks("pass"), "exitCode": 0 }),
            json!({ "state": "admitted", "armed": true, "ok": true, "refusalCode": Value::Null,
                    "checks": json!({ "size": "pass", "sha512": "fail", "manifest_binding": "pass",
                                      "version_anti_rollback": "pass", "authenticode": "pass" }),
                    "exitCode": 0 }),
            json!({ "state": "admitted", "armed": true, "ok": true, "refusalCode": Value::Null,
                    "checks": checks("fail"), "exitCode": 0 }),
        ] {
            let mut response = admitted();
            response["updaterVerification"] = mutation.clone();
            assert_eq!(
                dispatch(
                    &StubAuthority(response),
                    "updates.installAndRestart",
                    &request
                )["ok"],
                json!(false),
                "accepted {mutation}"
            );
        }

        let mut unsigned = admitted();
        unsigned["updaterVerification"]["signerPolicyMode"] = json!("unsigned-accepted");
        unsigned["updaterVerification"]["checks"]["authenticode"] =
            json!("skipped_unsigned_policy");
        assert_eq!(
            dispatch(
                &StubAuthority(unsigned),
                "updates.installAndRestart",
                &request,
            )["ok"],
            json!(false),
            "an unsigned-accepted verifier result crossed the DesktopHost adapter"
        );
    }

    #[test]
    fn a_recorded_downgrade_never_crosses_as_an_install() {
        let mut rollback = admitted();
        rollback["updaterVerification"]["state"] = json!("refused");
        rollback["updaterVerification"]["ok"] = json!(false);
        rollback["updaterVerification"]["reason"] = json!("rust_gate_refused");
        rollback["updaterVerification"]["detail"] = json!("target is not newer than current");
        rollback["updaterVerification"]["refusalCode"] = json!("version_not_newer");
        rollback["updaterVerification"]["checks"] = checks("fail");
        rollback["updaterVerification"]["exitCode"] = json!(1);
        assert_eq!(
            dispatch(
                &StubAuthority(rollback.clone()),
                "updates.rollbackInstall",
                &json!({ "version": "0.1.9", "rollback": true })
            )["ok"],
            json!(false)
        );
        let mut forward = admitted();
        forward["updaterVerification"] = rollback["updaterVerification"].clone();
        assert_eq!(
            dispatch(
                &StubAuthority(forward),
                "updates.installAndRestart",
                &json!({ "version": "0.2.0" })
            )["ok"],
            json!(false)
        );
    }

    #[test]
    fn a_handoff_with_no_verification_at_all_is_refused() {
        let unverified = json!({ "ok": true, "version": "0.2.0", "processId": 4242 });
        assert_eq!(
            dispatch(
                &StubAuthority(unverified),
                "updates.openStagedInstaller",
                &json!({ "version": "0.2.0" })
            )["ok"],
            json!(false)
        );
        // An observation answer legitimately carries no verification.
        let observation = json!({
            "ok": true, "observation": {
                "schema": "codevalanche.update-restart-activity@1",
                "nonce": "a".repeat(48), "fingerprint": "b".repeat(64),
                "version": "0.2.0", "rollback": false,
                "activeTaskCount": 0, "observedAtMs": 1_000
            }
        });
        assert_eq!(
            dispatch(
                &StubAuthority(observation.clone()),
                "updates.installAndRestart",
                &json!({ "version": "0.2.0" })
            ),
            observation
        );
    }

    // Lot G — G3 (RS-02): the unsigned dev handoff's own answers
    // (`update_handoff.rs`, `open_unsigned_dev` and `install_unsigned_dev_with_spawn`).
    fn unsigned_dev_verification() -> Value {
        json!({
            "mode": "sha512_unsigned_dev",
            "checks": { "size": "pass", "sha512": "pass", "authenticode": "not_evaluated" },
            "detail": "unsigned dev build: bytes match the dev feed; silent install relaunches the app",
        })
    }

    fn unsigned_dev_install() -> Value {
        json!({
            "ok": true, "version": "0.2.0", "audited": true,
            "updaterVerification": unsigned_dev_verification(),
            "handoffIdentity": Value::Null, "processId": 4242
        })
    }

    fn unsigned_dev_open() -> Value {
        json!({
            "ok": true, "version": "0.2.0",
            "updaterVerification": unsigned_dev_verification(),
            "handoffIdentity": Value::Null, "processId": 4242
        })
    }

    #[test]
    fn a_build_without_signer_pins_admits_the_unsigned_dev_handoff_it_performs() {
        let mut open_unaudited = unsigned_dev_open();
        open_unaudited["audited"] = json!(false);
        let answers = [
            ("updates.installAndRestart", unsigned_dev_install()),
            ("updates.openStagedInstaller", unsigned_dev_open()),
            ("updates.openStagedInstaller", open_unaudited),
        ];
        for (path, answer) in &answers {
            assert!(
                validate_response_for(path, answer, false).is_ok(),
                "{path}: the unsigned dev answer of a build with no pins was refused: {answer}"
            );
            // A shell that embeds pins never takes that path, so there the
            // same answer is not an admitted install.
            assert!(
                validate_response_for(path, answer, true).is_err(),
                "{path}: a pinned build accepted an unsigned answer"
            );
        }
        // This build (cargo test embeds no pins) answers like the no-pins case.
        assert_eq!(
            validate_response("updates.installAndRestart", &unsigned_dev_install()).is_ok(),
            !build_has_signer_pins()
        );

        // Nothing else crosses on the strength of "no pins".
        let mut other_mode = unsigned_dev_install();
        other_mode["updaterVerification"]["mode"] = json!("sha512_unsigned");
        let mut sha_failed = unsigned_dev_install();
        sha_failed["updaterVerification"]["checks"]["sha512"] = json!("fail");
        let mut authenticode_claimed = unsigned_dev_install();
        authenticode_claimed["updaterVerification"]["checks"]["authenticode"] = json!("pass");
        let mut extra_check = unsigned_dev_install();
        extra_check["updaterVerification"]["checks"]["manifest_binding"] = json!("pass");
        let mut no_detail = unsigned_dev_install();
        no_detail["updaterVerification"]
            .as_object_mut()
            .expect("verification")
            .remove("detail");
        let mut signed_without_identity = admitted();
        signed_without_identity["handoffIdentity"] = Value::Null;
        let mut identity_with_unsigned = admitted();
        identity_with_unsigned["updaterVerification"] = unsigned_dev_verification();
        let mut pid_zero = unsigned_dev_install();
        pid_zero["processId"] = json!(0);
        let mut missing_audited = unsigned_dev_install();
        missing_audited.as_object_mut().expect("answer").remove("audited");
        for (path, hostile) in [
            ("updates.installAndRestart", other_mode),
            ("updates.installAndRestart", sha_failed),
            ("updates.installAndRestart", authenticode_claimed),
            ("updates.installAndRestart", extra_check),
            ("updates.installAndRestart", no_detail),
            ("updates.installAndRestart", signed_without_identity),
            ("updates.installAndRestart", identity_with_unsigned),
            ("updates.installAndRestart", pid_zero),
            ("updates.installAndRestart", missing_audited),
        ] {
            assert!(
                validate_response_for(path, &hostile, false).is_err(),
                "{path}: accepted {hostile}"
            );
        }
    }

    // Lot G — G3 (RS-02, same class): a freeze refusal whose activity snapshot
    // could not be read carries `observation: null`
    // (`authorities/update.rs`, `install_with_consent`). Its own code must reach
    // the Studio instead of the generic `update_result_invalid`.
    #[test]
    fn a_refusal_whose_observation_could_not_be_read_keeps_its_own_code() {
        let refusal = json!({
            "ok": false, "error": "update_restart_quiescing", "observation": Value::Null
        });
        for (path, request) in [("updates.installAndRestart", json!({ "version": "0.2.0" }))] {
            assert_eq!(dispatch(&StubAuthority(refusal.clone()), path, &request), refusal, "{path}");
        }
        // A success still needs its observation, and a code is still a code.
        for hostile in [
            json!({ "ok": true, "observation": Value::Null }),
            json!({ "ok": false, "error": "Update Failed!", "observation": Value::Null }),
        ] {
            assert_eq!(
                dispatch(
                    &StubAuthority(hostile.clone()),
                    "updates.installAndRestart",
                    &json!({ "version": "0.2.0" })
                )["error"],
                json!(RESULT_INVALID),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn rust_matches_the_shared_exact_update_response_corpus() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(std::path::Path::parent)
            .expect("repository")
            .join("tests")
            .join("fixtures")
            .join("codevalanche-update-response-parity.json");
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("fixture JSON");
        for entry in fixture["cases"].as_array().expect("cases") {
            let name = entry["name"].as_str().expect("name");
            let path = entry["path"].as_str().expect("path");
            let expected = entry["valid"].as_bool().expect("valid");
            assert_eq!(
                validate_response(path, &entry["response"]).is_ok(),
                expected,
                "{name}"
            );
        }
    }
}

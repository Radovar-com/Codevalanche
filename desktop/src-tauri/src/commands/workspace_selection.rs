//! Tauri command adapters for the three workspace-selection pickers.
//!
//! Contract:
//! `lib/desktop/host-contract/codevalancheDesktopHostWorkspaceSelectionSchemas.ts`.
//! Injected authority: the dialog seam of `workspace-ipc.cjs`
//! (`installCodevalancheDesktopWorkspacePickerIpc` and its `buildResult`).
//!
//! All three take NO argument. That is the security property, not an
//! omission: the renderer asks the host to open a picker, and the host decides
//! what was picked. A parameter here would be a renderer-chosen path.

use serde_json::Value;

use super::selection_reply::{Bridge, BridgeError, Flag};
use super::validation::{empty_request, is_canonical_absolute_path, Checked, Refusal};

pub const PATHS: &[&str] = &[
    "createWorkspaceFolder",
    "pickGithubImportFolder",
    "pickWorkspaceFolder",
];

pub(super) const REQUEST_INVALID: &str = "workspace_selection_request_invalid";
pub(super) const RESULT_INVALID: &str = "workspace_selection_result_invalid";

pub trait WorkspaceSelectionAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    if !PATHS.contains(&path) {
        return Err(Refusal(REQUEST_INVALID));
    }
    empty_request(request, REQUEST_INVALID)
}

/// `<base64url payload>.<base64url HMAC-SHA256>` — 32 bytes of signature is 43
/// base64url characters. The proof binds the destination the picker returned, so
/// a success without one is a selection the import route must not trust.
fn is_picker_proof(value: &str) -> bool {
    let Some((payload, signature)) = value.split_once('.') else {
        return false;
    };
    let base64url = |text: &str| {
        !text.is_empty()
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    };
    payload.len() <= 4_096 && base64url(payload) && signature.len() == 43 && base64url(signature)
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(());
    }
    let canceled = object.get("canceled").and_then(Value::as_bool);
    match canceled {
        Some(true) => {
            // A cancellation carries no path at all.
            if object.get("path").is_some_and(|value| !value.is_null()) {
                return Err(Refusal(RESULT_INVALID));
            }
            Ok(())
        }
        Some(false) => {
            let path_value = object
                .get("path")
                .and_then(Value::as_str)
                .ok_or(Refusal(RESULT_INVALID))?;
            if !is_canonical_absolute_path(path_value) {
                return Err(Refusal(RESULT_INVALID));
            }
            if path == "pickGithubImportFolder" {
                match object.get("pickerProof").and_then(Value::as_str) {
                    Some(proof) if is_picker_proof(proof) => Ok(()),
                    _ => Err(Refusal(RESULT_INVALID)),
                }
            } else if object.contains_key("pickerProof") {
                Err(Refusal(RESULT_INVALID))
            } else {
                Ok(())
            }
        }
        None => Err(Refusal(RESULT_INVALID)),
    }
}

pub(super) fn refused(refusal: Refusal) -> Value {
    Bridge::Refused { ok: Flag, error: BridgeError(refusal.code()) }.wire()
}

pub fn dispatch<A: WorkspaceSelectionAuthority>(
    authority: &A,
    path: &str,
    request: &Value,
) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refused(refusal);
    }
    let response = authority.invoke(path, request);
    match validate_response(path, &response) {
        Ok(()) => response,
        Err(refusal) => refused(refusal),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl WorkspaceSelectionAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn proof() -> String {
        format!("{}.{}", "p".repeat(80), "s".repeat(43))
    }

    #[test]
    fn all_three_pickers_take_no_argument() {
        assert_eq!(PATHS.len(), 3);
        for path in PATHS {
            assert!(validate_request(path, &Value::Null).is_ok());
            // A renderer-named path would be the whole point of the picker gone.
            assert!(validate_request(path, &json!({ "path": "C:\\Windows" })).is_err());
            assert!(validate_request(path, &json!({})).is_err());
        }
        assert!(validate_request("pickAnything", &Value::Null).is_err());
    }

    #[test]
    fn a_selected_path_must_be_canonical_and_absolute() {
        let honest = json!({ "ok": true, "canceled": false, "path": "C:\\work\\repo" });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "pickWorkspaceFolder",
                &Value::Null
            ),
            honest
        );
        for hostile in [
            json!({ "ok": true, "canceled": false, "path": "C:\\work\\..\\Windows" }),
            json!({ "ok": true, "canceled": false, "path": "work\\repo" }),
            json!({ "ok": true, "canceled": false, "path": " C:\\work " }),
            json!({ "ok": true, "canceled": false, "path": Value::Null }),
            json!({ "ok": true, "canceled": true, "path": "C:\\work\\repo" }),
            json!({ "ok": true }),
        ] {
            let answer = dispatch(
                &StubAuthority(hostile.clone()),
                "pickWorkspaceFolder",
                &Value::Null,
            );
            assert_eq!(answer["ok"], json!(false), "accepted {hostile}");
        }
    }

    #[test]
    fn a_github_import_selection_without_its_proof_is_refused() {
        let honest = json!({
            "ok": true, "canceled": false, "path": "C:\\work\\imports", "pickerProof": proof()
        });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "pickGithubImportFolder",
                &Value::Null
            ),
            honest
        );
        for hostile in [
            json!({ "ok": true, "canceled": false, "path": "C:\\work\\imports" }),
            json!({ "ok": true, "canceled": false, "path": "C:\\work\\imports", "pickerProof": "nope" }),
            json!({
                "ok": true, "canceled": false, "path": "C:\\work\\imports",
                "pickerProof": format!("{}.{}", "p".repeat(80), "s".repeat(42))
            }),
        ] {
            let answer = dispatch(
                &StubAuthority(hostile.clone()),
                "pickGithubImportFolder",
                &Value::Null,
            );
            assert_eq!(answer["ok"], json!(false), "accepted {hostile}");
        }
        // And the plain pickers must never start carrying one.
        let stray = json!({
            "ok": true, "canceled": false, "path": "C:\\work", "pickerProof": proof()
        });
        assert_eq!(
            dispatch(&StubAuthority(stray), "pickWorkspaceFolder", &Value::Null)["ok"],
            json!(false)
        );
    }

    #[test]
    fn a_cancellation_and_a_refusal_pass_through() {
        let canceled = json!({ "ok": true, "canceled": true, "path": Value::Null });
        assert_eq!(
            dispatch(
                &StubAuthority(canceled.clone()),
                "createWorkspaceFolder",
                &Value::Null
            ),
            canceled
        );
        let refusal = json!({ "ok": false, "canceled": false, "path": Value::Null, "error": "unauthorized_sender" });
        assert_eq!(
            dispatch(
                &StubAuthority(refusal.clone()),
                "createWorkspaceFolder",
                &Value::Null
            ),
            refusal
        );
    }
}

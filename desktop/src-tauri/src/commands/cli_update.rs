//! Tauri command adapters for `cliUpdates.getState`, `.onProgress`, `.install`, `.update`.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas.ts`.
//! Injected authority: the runner/route seam of `cli-update.cjs`
//! (`input.runner`, `input.resolveCurrentRoute`, `input.applicationUpdater`).
//! The adapter never runs an updater itself and never names an executable —
//! `cli-update.cjs` resolves the route and the path host-side, which is what
//! keeps a renderer from aiming a self-update at an arbitrary binary.
//!
//! The producer gap it closes: an unknown CLI id currently answers `null` on
//! `getState`, which reads as "nothing has happened yet" rather than "that is
//! not a CLI this host manages".

use serde_json::Value;

use super::validation::{empty_request, enum_field, exact_object, Checked, Refusal};
#[path = "cli_update/wire.rs"]
pub mod wire;

pub const PATHS: &[&str] = &[
    "cliUpdates.getState",
    "cliUpdates.install",
    "cliUpdates.onProgress",
    "cliUpdates.update",
];

const NOT_RUNNABLE: &str = "cli_update_not_runnable";
const CLI_IDS: &[&str] = &["claude", "gemini", "kimi", "codex"];
const INSTALLABLE_CLI_IDS: &[&str] = &["claude"];
const PHASES: &[&str] = &["validating", "updating", "rechecking", "complete", "failed"];
const ROUTE_KINDS: &[&str] = &[
    "claude_native_self_update",
    "codevalanche_release",
    "codex_release_update",
];

/// The injected CLI-update authority — the same operation queue `cli-update.cjs`
/// installs, so there is one in-flight operation per CLI and one publisher.
pub trait CliUpdateAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "cliUpdates.onProgress" => empty_request(request, NOT_RUNNABLE),
        "cliUpdates.getState" | "cliUpdates.update" => {
            let object = exact_object(request, &["cliId"], &[], NOT_RUNNABLE)?;
            enum_field(object, "cliId", CLI_IDS, NOT_RUNNABLE)?;
            Ok(())
        }
        "cliUpdates.install" => {
            let object = exact_object(request, &["cliId"], &[], NOT_RUNNABLE)?;
            enum_field(object, "cliId", INSTALLABLE_CLI_IDS, NOT_RUNNABLE)?;
            Ok(())
        }
        _ => Err(Refusal(NOT_RUNNABLE)),
    }
}

/// A progress frame on its way to the webview.
///
/// The schema string is checked because it is the wire version: a frame from an
/// older publisher would carry fields the renderer reads differently.
pub fn validate_progress_frame(frame: &Value) -> Checked<()> {
    wire::validate_progress(frame)?;
    let Some(object) = frame.as_object() else {
        return Err(Refusal("cli_update_frame_invalid"));
    };
    if object.get("schema").and_then(Value::as_str)
        != Some(wire::PROGRESS_SCHEMA)
    {
        return Err(Refusal("cli_update_frame_invalid"));
    }
    enum_field(object, "cliId", CLI_IDS, "cli_update_frame_invalid")?;
    enum_field(object, "phase", PHASES, "cli_update_frame_invalid")?;
    match object.get("routeKind") {
        Some(Value::Null) => {}
        Some(Value::String(kind)) if ROUTE_KINDS.contains(&kind.as_str()) => {}
        _ => return Err(Refusal("cli_update_frame_invalid")),
    }
    // An executable path has never crossed this channel, and a frame that
    // started carrying one would be a self-update target a renderer could read.
    if object.contains_key("executablePath") {
        return Err(Refusal("cli_update_frame_invalid"));
    }
    Ok(())
}

/// The two success envelopes bind outcome, CLI id and route kind to each other:
/// codex never takes a claude route, and claude never stages a release.
pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    if path == "cliUpdates.getState" {
        return match response {
            Value::Null => Ok(()),
            value if value.get("ok").is_some() => wire::validate_failure(value, true),
            value => validate_progress_frame(value),
        };
    }
    let Some(object) = response.as_object() else {
        return Err(Refusal("cli_update_response_invalid"));
    };
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return wire::validate_failure(response, false);
    }
    let outcome = object.get("outcome").and_then(Value::as_str);
    let cli_id = object.get("cliId").and_then(Value::as_str);
    let route_kind = object.get("routeKind").and_then(Value::as_str);
    let bound = matches!(
        (outcome, cli_id, route_kind),
        (Some("updated"), Some("claude"), Some("claude_native_self_update"))
            | (Some("installed"), Some("claude"), Some("claude_native_self_update"))
            | (
                Some("pending_restart"),
                Some("codex"),
                Some("codevalanche_release")
            )
            | (Some("updated"), Some("codex"), Some("codex_release_update"))
    );
    // No "reverted" outcome: there is no revert (owner, 11 Oct 2026).
    if !bound {
        return Err(Refusal("cli_update_response_invalid"));
    }
    wire::validate_result_fields(response, outcome.unwrap_or_default())?;
    // "updated" and "pending restart" are different states; an answer claiming
    // both leaves the settings card unable to say what happened.
    let pending = object.get("pendingRestart").and_then(Value::as_bool);
    if matches!(outcome, Some("updated" | "installed")) && pending != Some(false) {
        return Err(Refusal("cli_update_response_invalid"));
    }
    if outcome == Some("pending_restart") && pending != Some(true) {
        return Err(Refusal("cli_update_response_invalid"));
    }
    Ok(())
}

pub fn dispatch<A: CliUpdateAuthority>(authority: &A, path: &str, request: &Value) -> Value {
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

    impl CliUpdateAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn frame() -> Value {
        json!({
            "schema": "codevalanche.desktop.cli-update-progress@2",
            "cliId": "claude",
            "operationId": "codevalanche.cli-update/claude/1",
            "sequence": 1,
            "phase": "updating",
            "routeKind": "claude_native_self_update",
            "beforeVersion": "1.2.3",
            "afterVersion": Value::Null,
            "pendingRestart": false,
            "error": Value::Null,
            "updatedAt": 1_772_000_000_000i64
        })
    }

    #[test]
    fn the_adapter_covers_install_update_state_and_progress_methods() {
        assert_eq!(PATHS.len(), 4);
        assert!(PATHS.contains(&"cliUpdates.install"));
    }

    #[test]
    fn install_is_closed_to_claude_and_update_keeps_codex_repair() {
        assert!(validate_request("cliUpdates.update", &json!({ "cliId": "claude" })).is_ok());
        assert!(validate_request("cliUpdates.update", &json!({ "cliId": "gemini" })).is_ok());
        assert!(validate_request("cliUpdates.update", &json!({ "cliId": "kimi" })).is_ok());
        assert!(validate_request("cliUpdates.getState", &json!({ "cliId": "codex" })).is_ok());
        // Only Claude Code has an official installer to run; the others are the user's own.
        assert!(validate_request("cliUpdates.install", &json!({ "cliId": "claude" })).is_ok());
        for cli_id in ["gemini", "kimi", "codex"] {
            assert!(validate_request("cliUpdates.install", &json!({ "cliId": cli_id })).is_err());
        }
        for hostile in [
            json!({ "cliId": "grok" }),
            json!({ "cliId": "claude", "force": true }),
            // an executable path would be a self-update target the renderer chose
            json!({ "cliId": "claude", "executablePath": "C:\\evil.exe" }),
            json!({}),
            json!("claude"),
        ] {
            assert!(
                validate_request("cliUpdates.update", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
        assert!(validate_request("cliUpdates.onProgress", &Value::Null).is_ok());
        assert!(validate_request("cliUpdates.onProgress", &json!({})).is_err());
    }

    #[test]
    fn there_is_no_revert_method_and_no_reverted_outcome() {
        // Owner, 11 Oct 2026: no revert anywhere.
        assert!(!PATHS.contains(&"cliUpdates.revert"));
        for cli_id in ["claude", "gemini", "kimi"] {
            assert!(validate_request("cliUpdates.revert", &json!({"cliId":cli_id})).is_err());
            let route_kind = match cli_id {
                "claude" => "claude_native_self_update",
                _ => "unavailable",
            };
            let answer = json!({"ok":true,"outcome":"reverted","cliId":cli_id,"routeKind":route_kind,"beforeVersion":"2.1.1","afterVersion":"0.42.0","pendingRestart":false});
            assert!(validate_response("cliUpdates.update", &answer).is_err());
            assert!(validate_response("cliUpdates.install", &answer).is_err());
        }
    }

    #[test]
    fn progress_frames_keep_their_wire_version_and_carry_no_paths() {
        assert!(validate_progress_frame(&frame()).is_ok());
        for hostile in [
            {
                let mut value = frame();
                value["schema"] = json!("codevalanche.desktop.cli-update-progress@1");
                value
            },
            {
                let mut value = frame();
                value["phase"] = json!("downloading");
                value
            },
            {
                let mut value = frame();
                value["routeKind"] = json!("npm");
                value
            },
            {
                let mut value = frame();
                value["executablePath"] = json!("C:\\claude.exe");
                value
            },
        ] {
            assert!(
                validate_progress_frame(&hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn getstate_treats_null_as_a_real_answer() {
        let authority = StubAuthority(Value::Null);
        assert_eq!(
            dispatch(
                &authority,
                "cliUpdates.getState",
                &json!({ "cliId": "claude" })
            ),
            Value::Null
        );
        let authority = StubAuthority(frame());
        assert_eq!(
            dispatch(
                &authority,
                "cliUpdates.getState",
                &json!({ "cliId": "claude" })
            ),
            frame()
        );
    }

    #[test]
    fn outcome_cli_id_and_route_kind_must_agree() {
        let updated = json!({
            "ok": true, "outcome": "updated", "cliId": "claude",
            "routeKind": "claude_native_self_update", "beforeVersion": "1.2.3",
            "afterVersion": "1.3.0", "pendingRestart": false
        });
        assert_eq!(
            dispatch(
                &StubAuthority(updated.clone()),
                "cliUpdates.update",
                &json!({ "cliId": "claude" })
            ),
            updated
        );

        for hostile in [
            json!({
                "ok": true, "outcome": "updated", "cliId": "codex",
                "routeKind": "claude_native_self_update", "pendingRestart": false
            }),
            json!({
                "ok": true, "outcome": "updated", "cliId": "claude",
                "routeKind": "claude_native_self_update", "pendingRestart": true
            }),
            // An npm route is not an update route any more.
            json!({
                "ok": true, "outcome": "updated", "cliId": "gemini",
                "routeKind": "gemini_npm_global", "beforeVersion": "1.2.3",
                "afterVersion": "1.3.0", "pendingRestart": false
            }),
            json!({
                "ok": true, "outcome": "pending_restart", "cliId": "codex",
                "routeKind": "codevalanche_release", "pendingRestart": false
            }),
        ] {
            let answer = dispatch(
                &StubAuthority(hostile.clone()),
                "cliUpdates.update",
                &json!({ "cliId": "claude" }),
            );
            assert_eq!(answer["ok"], json!(false), "accepted {hostile}");
        }
    }
}

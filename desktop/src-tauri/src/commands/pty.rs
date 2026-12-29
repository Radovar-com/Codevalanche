//! Tauri command adapters for the 9 interactive-PTY methods.
//!
//! The adapter is deliberately thin. It does three things and nothing else:
//!
//!   1. validates the request using the rules exported to the Studio client;
//!   2. delegates to the SAME injected authority the Electron handler uses —
//!      `pty-ipc.cjs` takes its host through `input.host`, and this trait is
//!      that seam, so the PTY host stays the one implementation;
//!   3. validates the security-load-bearing parts of the answer on the way out.
//!
//! What it does NOT do is re-implement the terminal. There is no second spawn
//! path, no second containment mechanism, and no fallback: an authority that is
//! not wired refuses, exactly like the Electron surface does.
//!
//! Every refusal code here is a code the Electron handler already emits, so a
//! refused call reads identically on both shells.

use serde_json::Value;

use super::validation::{
    array_field, bool_field, bounded_string, empty_request, enum_field, exact_object, integer_in, is_pty_session_id,
    Checked, Refusal,
};

mod ended_row;
pub(crate) use ended_row::ended_row_readable;

const INVALID_SESSION_ID: &str = "codevalanche_pty_invalid_session_id";
const INVALID_INPUT: &str = "codevalanche_pty_invalid_input";
const INPUT_TOO_LARGE: &str = "codevalanche_pty_input_too_large";
/// `MAXIMUM_PTY_INPUT_LENGTH` in pty-ipc.cjs.
const MAXIMUM_WRITE_LENGTH: usize = 64 * 1024;
const MAX_PATH_LENGTH: usize = 32_767;
const MAX_WORKSPACE_ID_LENGTH: usize = 128;
const MAX_VIEWPORT_AXIS: i64 = 1_000;
const SHELLS: &[&str] = super::authorities::pty_plan::SUPPORTED_SHELLS;

/// The injected PTY authority — the `input.host` seam of `pty-ipc.cjs`.
///
/// A `path` plus a validated request goes in and the authority's own answer
/// comes back. The adapter never constructs a session, an invocation or an
/// owner stamp: those are the host's, and an adapter that could mint one would
/// be a second door onto the same guarantee.
pub trait PtyAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

// The same rules select the decoder and describe its input to the export.
// Keep the original value borrowed so optional keys, false and zero survive
// dispatch exactly as received. Only this module can construct a Request.
#[derive(Clone, Copy)]
enum Input {
    Session,
    Text(usize),
    Shell,
    Axis,
    Approved,
    Data,
    Offset,
    Bytes,
}

const REPLAY_MAX_BYTES: i64 = 64 * 1024;

impl Input {
    fn check(self, object: &serde_json::Map<String, Value>, key: &str) -> Checked<()> {
        match self {
            Self::Session => session_id(object.get(key))?,
            Self::Text(max) => { bounded_string(object, key, max, INVALID_INPUT)?; }
            Self::Shell => { enum_field(object, key, SHELLS, INVALID_INPUT)?; }
            Self::Axis => { integer_in(object, key, 0, MAX_VIEWPORT_AXIS, INVALID_INPUT)?; }
            Self::Approved => { bool_field(object, key, INVALID_INPUT)?; }
            Self::Data => {
                let data = object.get(key).and_then(Value::as_str).ok_or(Refusal(INVALID_INPUT))?;
                if data.is_empty() { return Err(Refusal(INVALID_INPUT)); }
                if data.encode_utf16().count() > MAXIMUM_WRITE_LENGTH {
                    return Err(Refusal(INPUT_TOO_LARGE));
                }
            }
            Self::Offset => { integer_in(object, key, 0, i64::MAX, INVALID_INPUT)?; }
            Self::Bytes => { integer_in(object, key, 1, REPLAY_MAX_BYTES, INVALID_INPUT)?; }
        }
        Ok(())
    }

    fn schema(self) -> Value {
        use serde_json::json;
        match self {
            Self::Session => json!({"type":"string","format":"pty-session-id"}),
            Self::Text(max) => json!({"type":"string","minLength":1,"maxLength":max,"unit":"utf16","noNul":true}),
            Self::Shell => json!({"type":"string","enum":SHELLS}),
            Self::Axis => json!({"type":"integer","minimum":0,"maximum":MAX_VIEWPORT_AXIS}),
            Self::Approved => json!({"type":"boolean"}),
            Self::Data => json!({"type":"string","minLength":1,"maxLength":MAXIMUM_WRITE_LENGTH,"unit":"utf16"}),
            Self::Offset => json!({"type":"integer","minimum":0,"maximum":i64::MAX,"unit":"bytes"}),
            Self::Bytes => json!({"type":"integer","minimum":1,"maximum":REPLAY_MAX_BYTES,"unit":"bytes"}),
        }
    }
}

struct Request<'a> {
    path: &'a str,
    payload: &'a Value,
}

macro_rules! requests {
    ($($path:literal, $error:ident,
        { $($key:literal: $rule:expr),+ },
        { $($opt:literal: $extra:expr),* } $(, pair($x:literal, $y:literal))?;
    )+) => {
        pub const PATHS: &[&str] = &[$($path,)+ "pty.list", "pty.subscribe"];

        impl<'a> Request<'a> {
            fn parse(path: &'a str, payload: &'a Value) -> Checked<Self> {
                match path {
                    $($path => {
                        let object = exact_object(payload, &[$($key),+], &[$($opt),*], $error)?;
                        $($rule.check(object, $key)?;)+
                        $(if object.contains_key($opt) { $extra.check(object, $opt)?; })*
                        $(if object.contains_key($x) != object.contains_key($y) {
                            return Err(Refusal(INVALID_INPUT));
                        })?
                        Ok(Self { path: $path, payload })
                    })+
                    "pty.list" | "pty.subscribe" => {
                        empty_request(payload, INVALID_INPUT)?;
                        Ok(Self { path, payload })
                    }
                    _ => Err(Refusal(INVALID_INPUT)),
                }
            }
        }

        pub fn request_schemas() -> Value {
            serde_json::json!({
                "pty.list":{"type":"null"}, "pty.subscribe":{"type":"null"},
                $($path: {
                    "type":"object", "additionalProperties":false,
                    "required":[$($key),+], "optional":[$($opt),*],
                    "properties":{ $($key:$rule.schema(),)+ $($opt:$extra.schema(),)* },
                    "invalid":$error, $("paired":[$x, $y],)?
                }),+
            })
        }
    };
}

use Input::*;
requests! {
    "pty.close", INVALID_SESSION_ID, {"sessionId": Session}, {};
    "pty.interrupt", INVALID_SESSION_ID, {"sessionId": Session}, {};
    "pty.plan", INVALID_INPUT, {"workspaceRoot": Text(MAX_PATH_LENGTH)},
        {"workspaceId": Text(MAX_WORKSPACE_ID_LENGTH), "cwd": Text(MAX_PATH_LENGTH), "shell": Shell, "cols": Axis, "rows": Axis};
    "pty.replay", INVALID_INPUT, {"sessionId": Session, "fromOffset": Offset}, {"maxBytes": Bytes};
    "pty.resize", INVALID_INPUT, {"sessionId": Session, "cols": Axis, "rows": Axis}, {};
    "pty.start", INVALID_INPUT, {"sessionId": Session}, {"approved": Approved, "cols": Axis, "rows": Axis}, pair("cols", "rows");
    "pty.write", INVALID_INPUT, {"sessionId": Session, "data": Data}, {};
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    Request::parse(path, request).map(|_| ())
}

fn session_id(value: Option<&Value>) -> Checked<()> {
    match value.and_then(Value::as_str) {
        Some(text) if is_pty_session_id(text) => Ok(()),
        _ => Err(Refusal(INVALID_SESSION_ID)),
    }
}

/// The guarantees this adapter refuses to forward a violation of.
///
/// Not the whole result contract — the TypeScript guards remain the complete
/// statement — but the parts where a widened answer would mislead a user about
/// something they act on: who owns a session, and whether output was really
/// served.
pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal("codevalanche_pty_response_invalid"));
    };
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        // A refusal is the authority's to phrase; the adapter does not rewrite it.
        return Ok(());
    }
    match path {
        "pty.plan" => {
            let plan = object
                .get("plan")
                .ok_or(Refusal("codevalanche_pty_response_invalid"))?;
            owner_stamp(plan.get("owner"))
        }
        "pty.start" => owner_stamp(object.get("owner")),
        "pty.list" => {
            let sessions =
                array_field(object, "sessions", 128, "codevalanche_pty_response_invalid")?;
            for session in sessions {
                owner_stamp(session.get("owner"))?;
                // Output never rides the directory: the host keeps exactly two
                // copies of a stream and both are accounted for.
                if session.get("data").is_some() {
                    return Err(Refusal("codevalanche_pty_response_invalid"));
                }
            }
            Ok(())
        }
        "pty.replay" => {
            let replay = object
                .get("replay")
                .and_then(Value::as_object)
                .ok_or(Refusal("codevalanche_pty_response_invalid"))?;
            let served = replay.get("toOffset").is_some_and(|value| !value.is_null());
            let data = replay.get("data").and_then(Value::as_str).unwrap_or("");
            // A refused replay hands back no bytes. Forwarding bytes with no
            // span is how a reattach duplicates a screen.
            if !served && !data.is_empty() {
                return Err(Refusal("codevalanche_pty_response_invalid"));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn owner_stamp(owner: Option<&Value>) -> Checked<()> {
    let Some(owner) = owner.and_then(Value::as_object) else {
        return Err(Refusal("codevalanche_pty_owner_invalid"));
    };
    let kind = owner.get("kind").and_then(Value::as_str);
    let seam = owner.get("seam").and_then(Value::as_str);
    let paired = matches!(
        (kind, seam),
        (Some("user"), Some("user_terminal_ui")) | (Some("agent"), Some("agent_run"))
    );
    if !paired {
        return Err(Refusal("codevalanche_pty_owner_invalid"));
    }
    if kind == Some("user") {
        let anonymous = ["agentId", "agentLabel", "agentRunId"]
            .iter()
            .all(|key| owner.get(*key).is_some_and(Value::is_null));
        if !anonymous {
            return Err(Refusal("codevalanche_pty_owner_invalid"));
        }
    } else {
        let named = ["agentId", "agentLabel", "agentRunId"].iter().all(|key| {
            owner
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|text| !text.is_empty())
        });
        if !named {
            return Err(Refusal("codevalanche_pty_owner_invalid"));
        }
    }
    Ok(())
}

/// The complete adapter: validate in, delegate, validate out.
pub fn dispatch<A: PtyAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    let request = match Request::parse(path, request) {
        Ok(request) => request,
        Err(refusal) => return failure(refusal),
    };
    let response = authority.invoke(request.path, request.payload);
    match validate_response(request.path, &response) {
        Ok(()) => response,
        Err(refusal) => failure(refusal),
    }
}

/// `failure(code)` in pty-ipc.cjs: always three keys, and the message is always
/// null because the handler is only ever called with one argument.
fn failure(refusal: Refusal) -> Value {
    super::authorities::pty_plan::fields::failure(refusal.code())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    struct RecordingAuthority {
        calls: RefCell<Vec<String>>,
        response: Value,
    }

    impl RecordingAuthority {
        fn new(response: Value) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                response,
            }
        }
    }

    impl PtyAuthority for RecordingAuthority {
        fn invoke(&self, path: &str, _request: &Value) -> Value {
            self.calls.borrow_mut().push(path.to_owned());
            self.response.clone()
        }
    }

    fn user_owner() -> Value {
        json!({
            "kind": "user",
            "seam": "user_terminal_ui",
            "agentId": Value::Null,
            "agentLabel": Value::Null,
            "agentRunId": Value::Null
        })
    }

    #[test]
    fn the_studio_reads_the_same_terminal_owners() {
        let cases: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/contracts/shared-calculations/pty-owner.json")).unwrap();
        for owner in cases["valid"].as_array().unwrap() {
            assert!(owner_stamp(Some(owner)).is_ok(), "{owner}");
        }
        for owner in cases["invalid"].as_array().unwrap() {
            assert!(owner_stamp(Some(owner)).is_err(), "{owner}");
        }
    }

    #[test]
    fn the_adapter_covers_every_pty_method() {
        assert_eq!(PATHS.len(), 9);
    }

    #[test]
    fn plan_requests_are_refused_instead_of_clamped() {
        assert!(validate_request("pty.plan", &json!({ "workspaceRoot": "C:\\work" })).is_ok());
        assert!(validate_request(
            "pty.plan",
            &json!({ "workspaceRoot": "C:\\work", "cwd": "C:\\work\\src", "shell": "cmd", "cols": 120, "rows": 40 })
        )
        .is_ok());
        // A window mid-layout legitimately reports 0.
        assert!(
            validate_request("pty.plan", &json!({ "workspaceRoot": "C:\\w", "cols": 0 })).is_ok()
        );
        // ui-1141: the project the shell is opened in, a tag beside its folder.
        assert!(validate_request("pty.plan", &json!({ "workspaceRoot": "C:\\w", "workspaceId": "ws_a" })).is_ok());
        for bad in [json!(""), json!(7), json!(null), json!("w".repeat(129))] {
            assert!(validate_request("pty.plan", &json!({ "workspaceRoot": "C:\\w", "workspaceId": bad })).is_err());
        }
        for hostile in [
            json!({}),
            json!({ "workspaceRoot": "" }),
            json!({ "workspaceRoot": "C:\\w", "shell": "fish" }),
            json!({ "workspaceRoot": "C:\\w", "cols": 1001 }),
            json!({ "workspaceRoot": "C:\\w", "cols": 80.5 }),
            // Owner, 12 Oct 2026: there is no private (no-history) shell any more.
            json!({ "workspaceRoot": "C:\\w", "noHistory": true }),
            // the owner stamp is the host's; a request can never carry one
            json!({ "workspaceRoot": "C:\\w", "owner": { "kind": "agent" } }),
            json!({ "workspaceRoot": "C:\\w", "agentRunId": "run_1" }),
        ] {
            assert!(
                validate_request("pty.plan", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn writes_are_bounded_and_report_the_right_refusal() {
        assert!(
            validate_request("pty.write", &json!({ "sessionId": "pty_1", "data": "ls" })).is_ok()
        );
        let oversized =
            json!({ "sessionId": "pty_1", "data": "x".repeat(MAXIMUM_WRITE_LENGTH + 1) });
        assert_eq!(
            validate_request("pty.write", &oversized)
                .unwrap_err()
                .code(),
            INPUT_TOO_LARGE
        );
        let empty = json!({ "sessionId": "pty_1", "data": "" });
        assert_eq!(
            validate_request("pty.write", &empty).unwrap_err().code(),
            INVALID_INPUT
        );
        let bad_session = json!({ "sessionId": "../etc", "data": "ls" });
        assert_eq!(
            validate_request("pty.write", &bad_session)
                .unwrap_err()
                .code(),
            INVALID_SESSION_ID
        );
    }

    /// Q82: the requests the Studio really sends since `b9c576944`. The host
    /// asks natively, so `approved` is optional and a boolean when present;
    /// a viewport is whole or absent. The full list of what the client sends
    /// is pinned by `tests/pty_client_request_composition.rs`.
    #[test]
    fn start_accepts_the_studios_requests_and_refuses_malformed_ones() {
        for accepted in [
            // the + button, the automatic open and the CLI sign-in
            json!({ "sessionId": "pty_1", "cols": 120, "rows": 40 }),
            // withdrawing while the host asks: an explicit deny, no viewport
            json!({ "sessionId": "pty_1", "approved": false }),
            // the older full shape still validates; `true` grants nothing
            json!({ "sessionId": "pty_1", "approved": true, "cols": 80, "rows": 24 }),
            json!({ "sessionId": "pty_1", "approved": false, "cols": 80, "rows": 24 }),
            // a window mid-layout legitimately reports 0
            json!({ "sessionId": "pty_1", "cols": 0, "rows": 0 }),
            json!({ "sessionId": "pty_1" }),
        ] {
            assert!(
                validate_request("pty.start", &accepted).is_ok(),
                "refused {accepted}"
            );
        }
        for (hostile, code) in [
            (
                json!({ "sessionId": "pty_1", "approved": "true", "cols": 80, "rows": 24 }),
                INVALID_INPUT,
            ),
            (
                json!({ "sessionId": "pty_1", "approved": null }),
                INVALID_INPUT,
            ),
            (json!({ "sessionId": "pty_1", "cols": 80 }), INVALID_INPUT),
            (
                json!({ "sessionId": "pty_1", "approved": false, "rows": 24 }),
                INVALID_INPUT,
            ),
            (
                json!({ "sessionId": "pty_1", "cols": 1001, "rows": 24 }),
                INVALID_INPUT,
            ),
            (
                json!({ "sessionId": "pty_1", "cols": 80.5, "rows": 24 }),
                INVALID_INPUT,
            ),
            // the owner stamp is the host's; a request can never carry one
            (
                json!({ "sessionId": "pty_1", "cols": 80, "rows": 24, "owner": { "kind": "agent" } }),
                INVALID_INPUT,
            ),
            (json!({ "cols": 80, "rows": 24 }), INVALID_INPUT),
            (
                json!({ "sessionId": "../pty", "cols": 80, "rows": 24 }),
                INVALID_SESSION_ID,
            ),
        ] {
            assert_eq!(
                validate_request("pty.start", &hostile).map_err(Refusal::code),
                Err(code),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn dispatch_delegates_the_studios_start_and_withdrawal_untouched() {
        let declined = json!({ "ok": false, "error": "codevalanche_pty_approval_required", "message": Value::Null });
        let authority = RecordingAuthority::new(declined.clone());
        for request in [
            json!({ "sessionId": "pty_1", "cols": 120, "rows": 40 }),
            json!({ "sessionId": "pty_1", "approved": false }),
        ] {
            assert_eq!(dispatch(&authority, "pty.start", &request), declined);
        }
        assert_eq!(
            authority.calls.borrow().as_slice(),
            ["pty.start", "pty.start"]
        );
    }

    #[test]
    fn session_scoped_methods_share_one_exact_request() {
        for path in ["pty.close", "pty.interrupt"] {
            assert!(validate_request(path, &json!({ "sessionId": "pty_1" })).is_ok());
            assert!(
                validate_request(path, &json!({ "sessionId": "pty_1", "force": true })).is_err()
            );
            assert!(validate_request(path, &json!({})).is_err());
        }
    }

    #[test]
    fn zero_argument_methods_refuse_a_payload() {
        for path in ["pty.list", "pty.subscribe"] {
            assert!(validate_request(path, &Value::Null).is_ok());
            assert!(validate_request(path, &json!({})).is_err());
        }
    }

    #[test]
    fn bounded_replay_keeps_the_existing_dispatch_path_and_bounds_the_optional_field() {
        let declined = json!({ "ok": false, "error": "codevalanche_pty_unauthorized_sender" });
        let authority = RecordingAuthority::new(declined.clone());
        for request in [
            json!({ "sessionId": "pty_1", "fromOffset": 0 }),
            json!({ "sessionId": "pty_1", "fromOffset": 0, "maxBytes": 65536 }),
        ] {
            assert_eq!(dispatch(&authority, "pty.replay", &request), declined);
        }
        for max_bytes in [0, 65537] {
            let answer = dispatch(
                &authority,
                "pty.replay",
                &json!({ "sessionId": "pty_1", "fromOffset": 0, "maxBytes": max_bytes }),
            );
            assert_eq!(answer["error"], INVALID_INPUT);
        }
        assert_eq!(authority.calls.borrow().as_slice(), ["pty.replay", "pty.replay"]);
    }

    #[test]
    fn an_unknown_path_is_refused_rather_than_forwarded() {
        assert!(validate_request("pty.exec", &json!({})).is_err());
        // Owner, 12 Oct 2026: the process tree and the saved transcripts left
        // with the bottom panel; their paths are unknown paths now.
        for retired in [
            "pty.tree",
            "pty.transcriptList",
            "pty.transcriptRead",
            "pty.transcriptExport",
        ] {
            assert!(!PATHS.contains(&retired), "{retired}");
            assert!(validate_request(retired, &json!({ "sessionId": "pty_1" })).is_err());
            assert!(validate_request(retired, &Value::Null).is_err());
        }
        let authority = RecordingAuthority::new(json!({ "ok": true }));
        let answer = dispatch(&authority, "pty.exec", &json!({}));
        assert_eq!(answer["ok"], json!(false));
        assert!(authority.calls.borrow().is_empty());
    }

    #[test]
    fn dispatch_refuses_before_the_authority_runs() {
        let authority = RecordingAuthority::new(json!({ "ok": true }));
        let answer = dispatch(
            &authority,
            "pty.write",
            &json!({ "sessionId": "bad id", "data": "ls" }),
        );
        assert_eq!(answer["error"], json!(INVALID_SESSION_ID));
        assert_eq!(answer["message"], Value::Null);
        assert!(authority.calls.borrow().is_empty());
    }

    #[test]
    fn dispatch_delegates_a_valid_request_untouched() {
        let started = json!({
            "ok": true,
            "sessionId": "pty_1",
            "pid": 0,
            "startedAt": "2026-08-30T09:00:00.000Z",
            "owner": user_owner(),
            "environment": {
                "allowedNames": ["PATH"],
                "withheldCount": 47,
                "refusedNames": []
            }
        });
        let authority = RecordingAuthority::new(started.clone());
        let answer = dispatch(
            &authority,
            "pty.start",
            &json!({ "sessionId": "pty_1", "approved": true, "cols": 80, "rows": 24 }),
        );
        assert_eq!(answer, started);
        assert_eq!(authority.calls.borrow().as_slice(), ["pty.start"]);
    }

    #[test]
    fn an_anonymous_or_half_forged_owner_never_reaches_the_renderer() {
        let forged = json!({
            "ok": true,
            "sessionId": "pty_1",
            "plan": { "owner": { "kind": "agent", "seam": "user_terminal_ui" } }
        });
        let authority = RecordingAuthority::new(forged);
        let answer = dispatch(&authority, "pty.plan", &json!({ "workspaceRoot": "C:\\w" }));
        assert_eq!(answer["error"], json!("codevalanche_pty_owner_invalid"));

        let smuggled = json!({
            "ok": true,
            "sessionId": "pty_1",
            "plan": { "owner": { "kind": "user", "seam": "user_terminal_ui", "agentId": "codex", "agentLabel": Value::Null, "agentRunId": Value::Null } }
        });
        let authority = RecordingAuthority::new(smuggled);
        let answer = dispatch(&authority, "pty.plan", &json!({ "workspaceRoot": "C:\\w" }));
        assert_eq!(answer["error"], json!("codevalanche_pty_owner_invalid"));
    }

    #[test]
    fn a_refused_replay_may_not_carry_bytes() {
        let bytes_without_a_span = json!({
            "ok": true,
            "replay": {
                "status": "unaligned_cursor",
                "requestedFromOffset": 17,
                "fromOffset": Value::Null,
                "toOffset": Value::Null,
                "data": "output",
                "missingBytes": 0,
                "producedBytes": 400,
                "retainedFromOffset": 0
            }
        });
        let authority = RecordingAuthority::new(bytes_without_a_span);
        let answer = dispatch(
            &authority,
            "pty.replay",
            &json!({ "sessionId": "pty_1", "fromOffset": 17 }),
        );
        assert_eq!(answer["ok"], json!(false));
    }

    #[test]
    fn the_session_directory_may_not_smuggle_output() {
        let with_output = json!({
            "ok": true,
            "sessions": [{ "owner": user_owner(), "data": "secret" }],
            "ended": []
        });
        let authority = RecordingAuthority::new(with_output);
        let answer = dispatch(&authority, "pty.list", &Value::Null);
        assert_eq!(answer["ok"], json!(false));
    }

    #[test]
    fn a_refusal_from_the_authority_is_forwarded_verbatim() {
        let refusal = json!({ "ok": false, "error": "codevalanche_pty_no_authorized_plan", "message": Value::Null });
        let authority = RecordingAuthority::new(refusal.clone());
        let answer = dispatch(
            &authority,
            "pty.start",
            &json!({ "sessionId": "pty_1", "approved": true, "cols": 80, "rows": 24 }),
        );
        assert_eq!(answer, refusal);
    }
}

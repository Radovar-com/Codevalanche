//! Tauri command adapters for the four Performance & Power methods.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostPowerSchemas.ts`.
//! Injected authority: the native power host `windows-power.cjs` drives
//! (`createCodevalancheDesktopWindowsPowerAuthority`) plus the claim registry in
//! `codevalancheDesktopPowerActivity.cjs`.
//!
//! THE ONE RULE WORTH THE FILE, restated at the Tauri boundary: Windows grants
//! exactly one thing — the idle timer will not fire — and every other way a
//! machine sleeps still happens. A status frame claiming otherwise is refused
//! here rather than displayed, so the disclaimers stay part of the wire format
//! on both shells.
//!
//! None of these commands can change a power plan. `openWindowsPowerSettings`
//! takes no argument at all: the URI is a constant host-side.

use serde_json::Value;

use super::validation::{
    array_field, bounded_string, empty_request, enum_field, exact_object, Checked, Refusal,
};

pub const PATHS: &[&str] = &[
    "power.getStatus",
    "power.onEvent",
    "power.openWindowsPowerSettings",
    "power.publishActivity",
];

const REQUEST_INVALID: &str = "power_request_invalid";
const RESULT_INVALID: &str = "power_result_invalid";
/// `MAX_CLAIMS_PER_OWNER` in codevalancheDesktopPowerActivity.cjs.
const MAX_CLAIMS: usize = 256;
const MAX_WORK_ID: usize = 256;
// POWER_REQUEST_SCOPE: owned by codevalanche-windows-power (generate-wire-constants.mjs).
include!("power_wire_constants.generated.rs");
// Owner, 12 Oct 2026: `terminal_command` went with the terminal's Commands view,
// its only publisher.
const QUALIFYING_KINDS: &[&str] = &["agent_run", "automation_run"];
pub(super) const HOLD_REASONS: &[&str] = &[
    "holding",
    "setting_off",
    "no_qualifying_work",
    "authority_unavailable",
];
pub(super) const ACTIVITY_STATES: &[&str] = &["active", "idle", "locked", "low_power"];
const LID_CLOSE_ACTIONS: &[&str] = &[
    "do_nothing",
    "sleep",
    "hibernate",
    "shut_down",
    "unreadable",
];
const POWER_SOURCES: &[&str] = &["ac", "dc", "unknown"];

pub trait PowerAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "power.getStatus" | "power.onEvent" | "power.openWindowsPowerSettings" => {
            empty_request(request, REQUEST_INVALID)
        }
        "power.publishActivity" => {
            let object = exact_object(request, &["claims"], &[], REQUEST_INVALID)?;
            let claims = array_field(object, "claims", MAX_CLAIMS, REQUEST_INVALID)?;
            let mut work_ids: Vec<&str> = Vec::with_capacity(claims.len());
            for claim in claims {
                let entry = exact_object(claim, &["kind", "workId"], &[], REQUEST_INVALID)?;
                enum_field(entry, "kind", QUALIFYING_KINDS, REQUEST_INVALID)?;
                let work_id = bounded_string(entry, "workId", MAX_WORK_ID, REQUEST_INVALID)?;
                // The registry trims and then silently drops a duplicate. Both
                // are refusals here: a publisher is authoritative for its own
                // claim set, so a set the host would shrink is a set the caller
                // did not mean.
                if work_id.trim() != work_id || work_ids.contains(&work_id) {
                    return Err(Refusal(REQUEST_INVALID));
                }
                work_ids.push(work_id);
            }
            Ok(())
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

/// The scope disclaimers, checked as VALUES.
fn scope_claims_are_honest(frame: &serde_json::Map<String, Value>) -> bool {
    let is = |key: &str, expected: bool| frame.get(key).and_then(Value::as_bool) == Some(expected);
    frame.get("scope").and_then(Value::as_str) == Some(POWER_REQUEST_SCOPE)
        && is("preventsIdleSleep", true)
        && is("preventsDisplaySleep", false)
        && is("overridesManualSleep", false)
        && is("overridesLidClose", false)
        && is("overridesShutdown", false)
        && is("overridesLowBattery", false)
        && is("overridesPolicy", false)
        && is("executesWhileSuspended", false)
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    if object.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(());
    }
    match path {
        "power.getStatus" => {
            let frame = object
                .get("status")
                .and_then(Value::as_object)
                .ok_or(Refusal(RESULT_INVALID))?;
            if frame.get("type").and_then(Value::as_str) != Some("status") {
                return Err(Refusal(RESULT_INVALID));
            }
            if !scope_claims_are_honest(frame) {
                return Err(Refusal(RESULT_INVALID));
            }
            enum_field(frame, "lidCloseAction", LID_CLOSE_ACTIONS, RESULT_INVALID)?;
            enum_field(frame, "powerSource", POWER_SOURCES, RESULT_INVALID)?;
            // A hold that outlived the work it was issued for is the exact
            // defect this whole surface exists to prevent.
            let held = frame.get("held").and_then(Value::as_bool) == Some(true);
            let active = frame
                .get("activeTaskCount")
                .and_then(Value::as_i64)
                .unwrap_or(-1);
            if active < 0 || (held && active < 1) {
                return Err(Refusal(RESULT_INVALID));
            }
            enum_field(object, "holdReason", HOLD_REASONS, RESULT_INVALID)?;
            enum_field(object, "activityState", ACTIVITY_STATES, RESULT_INVALID)?;
            Ok(())
        }
        "power.publishActivity" => {
            enum_field(object, "holdReason", HOLD_REASONS, RESULT_INVALID)?;
            Ok(())
        }
        "power.openWindowsPowerSettings" => {
            // The URI is a constant host-side; an answer naming a different one
            // means something reached `openExternal` that should not have.
            if object.get("uri").and_then(Value::as_str) != Some("ms-settings:powersleep") {
                return Err(Refusal(RESULT_INVALID));
            }
            if object.get("mutatedPowerPlan").and_then(Value::as_bool) != Some(false) {
                return Err(Refusal(RESULT_INVALID));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// A sleep-interruption event on its way to the webview.
///
/// `executedWhileSuspended` is checked against `false`, not against "is a
/// boolean": nothing executed while the machine was suspended, and a frame that
/// says it did is refused rather than shown.
pub fn validate_sleep_event(event: &Value) -> Checked<()> {
    let Some(object) = event.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    if object.get("type").and_then(Value::as_str) != Some("sleepInterruption") {
        return Err(Refusal(RESULT_INVALID));
    }
    if object
        .get("executedWhileSuspended")
        .and_then(Value::as_bool)
        != Some(false)
    {
        return Err(Refusal(RESULT_INVALID));
    }
    Ok(())
}

pub fn dispatch<A: PowerAuthority>(authority: &A, path: &str, request: &Value) -> Value {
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

    impl PowerAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    #[test]
    fn shell_reply_power_ids_use_rust_whitespace_and_utf16() {
        let accepts = |id: &str| validate_request(
            "power.publishActivity",
            &json!({"claims":[{"kind":"agent_run","workId":id}]}),
        ).is_ok();
        let cases: Vec<(String, bool)> =
            serde_json::from_str(include_str!("shell_reply/power-work-ids.json")).unwrap();
        for (id, valid) in cases {
            assert_eq!(accepts(&id), valid, "{id:?}");
        }
        let edge = "🌍".repeat(MAX_WORK_ID / 2) + &"x".repeat(MAX_WORK_ID % 2);
        assert!(accepts(&edge));
        assert!(!accepts(&(edge + "x")));
    }

    fn status_frame() -> Value {
        json!({
            "type": "status",
            "held": true,
            "activeTaskCount": 2,
            "lidCloseAction": "sleep",
            "powerSource": "ac",
            "capabilities": { "systemRequiredRequest": true, "lidPolicyRead": true },
            "scope": "system_required_only",
            "preventsIdleSleep": true,
            "preventsDisplaySleep": false,
            "overridesManualSleep": false,
            "overridesLidClose": false,
            "overridesShutdown": false,
            "overridesLowBattery": false,
            "overridesPolicy": false,
            "executesWhileSuspended": false
        })
    }

    fn status_result(frame: Value) -> Value {
        json!({
            "ok": true,
            "status": frame,
            "authorityAvailable": true,
            "activeTaskCount": 2,
            "holdReason": "holding",
            "activityState": "active"
        })
    }

    #[test]
    fn the_adapter_covers_all_four_power_methods() {
        assert_eq!(PATHS.len(), 4);
    }

    #[test]
    fn claim_sets_the_registry_would_shrink_are_refused() {
        assert!(validate_request("power.publishActivity", &json!({ "claims": [] })).is_ok());
        assert!(validate_request(
            "power.publishActivity",
            &json!({ "claims": [{ "kind": "agent_run", "workId": "run_1" }] })
        )
        .is_ok());
        for hostile in [
            json!({ "claims": [{ "kind": "background_poll", "workId": "x" }] }),
            json!({ "claims": [{ "kind": "agent_run", "workId": " run_1 " }] }),
            json!({ "claims": [{ "kind": "agent_run", "workId": "" }] }),
            json!({ "claims": [
                { "kind": "agent_run", "workId": "run_1" },
                { "kind": "automation_run", "workId": "run_1" }
            ] }),
            // the owner is stamped from the sending frame, never sent
            json!({ "claims": [{ "kind": "agent_run", "workId": "run_1", "ownerId": "renderer:1" }] }),
            json!({ "claims": "run_1" }),
            json!({}),
        ] {
            assert!(
                validate_request("power.publishActivity", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn zero_argument_power_methods_refuse_a_payload() {
        for path in [
            "power.getStatus",
            "power.onEvent",
            "power.openWindowsPowerSettings",
        ] {
            assert!(validate_request(path, &Value::Null).is_ok());
            assert!(validate_request(path, &json!({ "plan": "high-performance" })).is_err());
        }
    }

    #[test]
    fn a_frame_claiming_authority_windows_never_granted_is_refused() {
        let authority = StubAuthority(status_result(status_frame()));
        assert_eq!(
            dispatch(&authority, "power.getStatus", &Value::Null)["ok"],
            json!(true)
        );
        for key in [
            "overridesLidClose",
            "overridesManualSleep",
            "overridesShutdown",
            "overridesLowBattery",
            "overridesPolicy",
            "preventsDisplaySleep",
            "executesWhileSuspended",
        ] {
            let mut frame = status_frame();
            frame[key] = json!(true);
            let answer = dispatch(
                &StubAuthority(status_result(frame)),
                "power.getStatus",
                &Value::Null,
            );
            assert_eq!(answer["ok"], json!(false), "{key} was forwarded");
        }
        let mut frame = status_frame();
        frame["preventsIdleSleep"] = json!(false);
        let answer = dispatch(
            &StubAuthority(status_result(frame)),
            "power.getStatus",
            &Value::Null,
        );
        assert_eq!(answer["ok"], json!(false));
    }

    #[test]
    fn a_hold_with_no_work_behind_it_is_refused() {
        let mut frame = status_frame();
        frame["activeTaskCount"] = json!(0);
        let answer = dispatch(
            &StubAuthority(status_result(frame)),
            "power.getStatus",
            &Value::Null,
        );
        assert_eq!(answer["ok"], json!(false));
    }

    #[test]
    fn the_settings_uri_stays_a_constant() {
        let honest =
            json!({ "ok": true, "uri": "ms-settings:powersleep", "mutatedPowerPlan": false });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "power.openWindowsPowerSettings",
                &Value::Null
            ),
            honest
        );
        for hostile in [
            json!({ "ok": true, "uri": "ms-settings:developers", "mutatedPowerPlan": false }),
            json!({ "ok": true, "uri": "ms-settings:powersleep", "mutatedPowerPlan": true }),
        ] {
            let answer = dispatch(
                &StubAuthority(hostile.clone()),
                "power.openWindowsPowerSettings",
                &Value::Null,
            );
            assert_eq!(answer["ok"], json!(false), "accepted {hostile}");
        }
    }

    #[test]
    fn a_sleep_event_may_never_claim_a_run_kept_executing() {
        let honest = json!({
            "type": "sleepInterruption",
            "suspendedAtMs": 1_772_000_000_000i64,
            "resumedAtMs": Value::Null,
            "activeTaskCountAtSuspend": 1,
            "executedWhileSuspended": false,
            "reconciled": false
        });
        assert!(validate_sleep_event(&honest).is_ok());
        let mut lying = honest.clone();
        lying["executedWhileSuspended"] = json!(true);
        assert!(validate_sleep_event(&lying).is_err());
    }
}

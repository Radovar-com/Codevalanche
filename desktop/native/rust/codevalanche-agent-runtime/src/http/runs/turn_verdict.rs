//! Read-time decisions shared by the Send stream, Stop reply and reconnect.
//! Older snapshots need no migration and no UI-specific fields on disk.
use super::history;
use crate::{kernel::RunStatus, projection::array};
use serde_json::{json, Value};

pub(super) fn stop_boundary(state: &Value) -> Value {
    match RunStatus::read(state) {
        Some(RunStatus::Cancelled) if state["stoppedWhenClosed"] == true => {
            return json!({"phase":"cancelled","whenClosed":true});
        }
        Some(RunStatus::Cancelled) => return json!({"phase":"cancelled"}),
        Some(RunStatus::CancelRequested) => {}
        Some(RunStatus::Running | RunStatus::WaitingApproval | RunStatus::WaitingUserInput)
            if state["cancelRequested"] == true => {}
        _ => return json!({"phase":"none"}),
    }
    if let Some(diff) =
        history::latest_external(state).and_then(|t| history::diff_preview(t, state))
    {
        if history::latest_decision(state, &diff).is_none_or(|d| d["result"].is_null()) {
            return json!({"phase":"diff_review_pending"});
        }
    }
    let Some(tool) = array(&state["toolCalls"])
        .iter()
        .rev()
        .find(|t| matches!(t["status"].as_str(), Some("requested" | "running")))
    else {
        return json!({"phase":"requested"});
    };
    let phase = match tool["cancelPolicy"].as_str() {
        Some("non_cancelable_after_start") => "waiting_non_cancelable_boundary",
        Some("boundary_only") => "waiting_safe_boundary",
        _ => "requested",
    };
    let capability = tool["capabilityId"].as_str().filter(|s| s.len() <= 256);
    json!({"phase": phase, "capabilityId": capability})
}

/// Reduce only the immutable admission tuple. The selected ID identifies the
/// selector row, while modelId identifies the provider model. Never substitute
/// one for the other or take an identity from provider output.
pub(super) fn turn_model(engine: &Value) -> Option<Value> {
    let choice = &engine["modelChoice"];
    let id = |value: &Value| value.as_str().is_some_and(|s| !s.trim().is_empty());
    if !["connectionId", "driverId", "harnessId"]
        .iter()
        .all(|key| id(&choice[*key]))
    {
        return None;
    }
    if choice["kind"] == "agent_default" {
        if engine.get("selectedModelId").is_some()
            || choice.get("modelId").is_some()
            || choice.get("harnessConnectionId").is_some()
            || choice.get("selectedModelId").is_some()
        {
            return None;
        }
        return Some(json!({"modelChoice": choice}));
    }
    if !id(&engine["selectedModelId"]) || !id(&choice["modelId"]) {
        return None;
    }
    let mut exact = json!({
        "connectionId": choice["connectionId"], "driverId": choice["driverId"],
        "harnessId": choice["harnessId"], "modelId": choice["modelId"]
    });
    if id(&choice["harnessConnectionId"]) {
        exact["harnessConnectionId"] = choice["harnessConnectionId"].clone();
    }
    Some(json!({"selectedModelId":engine["selectedModelId"],"modelChoice":exact}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancelled_boundary_remembers_the_first_request_even_without_the_event_window() {
        let request = |seq: u64, reason: &str| json!({"seq":seq,"kind":"run.cancel.requested","payloadV":1,"payload":{"reason":reason}});
        let cancelled = json!({"seq":3,"kind":"run.cancelled","payloadV":1,"payload":{}});
        let closed = "stopped_when_codevalanche_closed";
        for (first, next, expected) in [(closed, "user", true), ("user", closed, false)] {
            let state = crate::kernel::replay(&[request(1, first), request(2, next), cancelled.clone()]).unwrap();
            let boundary = stop_boundary(&state);
            assert_eq!(boundary["phase"], "cancelled");
            assert_eq!(boundary["whenClosed"] == true, expected);
        }
    }

    #[test]
    fn stop_boundary_changes_even_while_cancelling() {
        let mut state = json!({"status":"cancel_requested","cancelRequested":true,
            "toolCalls":[{"status":"running","capabilityId":"terminal.exec","cancelPolicy":"boundary_only"}]});
        assert_eq!(stop_boundary(&state)["phase"], "waiting_safe_boundary");
        state["toolCalls"][0]["cancelPolicy"] = json!("non_cancelable_after_start");
        assert_eq!(
            stop_boundary(&state)["phase"],
            "waiting_non_cancelable_boundary"
        );
        state["toolCalls"][0]["status"] = json!("resolved");
        assert_eq!(stop_boundary(&state)["phase"], "requested");
        state["status"] = json!("failed");
        assert_eq!(stop_boundary(&state)["phase"], "none");
    }
}

#[cfg(test)]
#[test]
fn public_turn_model_comes_from_the_admitted_engine() {
    fn read(engine: Value) -> Value {
        let value = json!({"runId":"r","state":{"runId":"r","toolCalls":[],"status":"running","engine":engine}});
        let raw = super::reads::public_json(&value.to_string()).unwrap();
        serde_json::from_str::<Value>(&raw).unwrap()["state"]["turnModel"].clone()
    }
    let choice = json!({"harnessId":"claude","driverId":"claude","modelId":"haiku","connectionId":"account"});
    let mut engine = json!({"selectedModelId":"selector","modelChoice":choice});
    engine["modelChoice"]["options"] = json!({"debug":true});
    assert_eq!(
        read(engine),
        json!({"selectedModelId":"selector","modelChoice":choice})
    );
    let default = json!({"kind":"agent_default","harnessId":"provider","connectionId":"account","driverId":"provider"});
    assert_eq!(
        read(json!({"modelChoice":default})),
        json!({"modelChoice":default})
    );
    assert!(read(json!({"selectedModelId":"selector"})).is_null());
    assert!(read(json!({"selectedModelId":"selector","modelChoice":default})).is_null());
}

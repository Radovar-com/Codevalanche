//! Strict, conservative join of the existing native activity observation and
//! the Node-owned background-work census. No missing source implies zero.
use super::demand::IdleObservation;
use serde_json::Value;

pub fn mobile_bridge(value: &Value, access_enabled: bool) -> IdleObservation {
    if access_enabled || value["accessEnabled"] == true {
        return IdleObservation::Busy;
    }
    match value["status"].as_str() {
        Some("starting" | "ready") => IdleObservation::Busy,
        Some("disabled") if value["ok"] == true && value["accessEnabled"] == false => {
            IdleObservation::Idle
        }
        _ if value["error"] == "feature_disabled" => IdleObservation::Idle,
        _ => IdleObservation::Unknown,
    }
}

pub fn combine(update: &Value, node: &Value, terminals: Option<usize>) -> IdleObservation {
    let Some(terminals) = terminals else {
        return IdleObservation::Unknown;
    };
    if terminals > 0 {
        return IdleObservation::Busy;
    }
    let native = update.get("observation");
    if update["ok"] != true
        || native.and_then(|v| v["schema"].as_str())
            != Some("codevalanche.update-restart-activity@1")
    {
        return IdleObservation::Unknown;
    }
    let count = |value: &Value| value.as_u64().filter(|n| *n <= 9_007_199_254_740_991);
    let Some(native_count) = native.and_then(|v| count(&v["activeTaskCount"])) else {
        return IdleObservation::Unknown;
    };
    if native_count > 0 {
        return IdleObservation::Busy;
    }
    let names = [
        "schema",
        "status",
        "backgroundInFlight",
        "pendingWakes",
        "activeMonitors",
        "scheduledAutomations",
        "unknownSources",
    ];
    let Some(row) = node.as_object() else {
        return IdleObservation::Unknown;
    };
    if row.len() != names.len()
        || names.iter().any(|key| !row.contains_key(*key))
        || node["schema"] != "codevalanche.node-lifecycle-idle@1"
    {
        return IdleObservation::Unknown;
    }
    let (Some(background), Some(wakes), Some(monitors), Some(automations), Some(unknown)) = (
        node["backgroundInFlight"].as_bool(),
        count(&node["pendingWakes"]),
        count(&node["activeMonitors"]),
        count(&node["scheduledAutomations"]),
        node["unknownSources"].as_array(),
    ) else {
        return IdleObservation::Unknown;
    };
    if !unknown.is_empty() || !unknown.iter().all(Value::is_string) {
        return IdleObservation::Unknown;
    }
    let busy = background || wakes != 0 || monitors != 0 || automations != 0;
    match node["status"].as_str() {
        Some("idle") if !busy => IdleObservation::Idle,
        Some("busy") => IdleObservation::Busy,
        _ => IdleObservation::Unknown,
    }
}

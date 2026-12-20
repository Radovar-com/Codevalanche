//! Private global census for application updates. Never renderer authority.
use serde_json::{json, Value};

pub(super) const UNKNOWN: &str = "update_activity_unavailable";
pub(super) const BUSY: &str = "update_activity_busy";
const MAX: u64 = 9_007_199_254_740_991;

pub(super) fn global_count(value: &Value) -> Result<u64, &'static str> {
    let row = value.as_object().ok_or(UNKNOWN)?;
    let names = ["schema", "status", "liveWorkers", "unknownWorkers", "runnableQueues", "pausedQueues", "unknownSources"];
    if row.len() != names.len() || names.iter().any(|name| !row.contains_key(*name))
        || row["schema"].as_str() != Some("codevalanche.update-idle@1") {
        return Err(UNKNOWN);
    }
    let count = |name: &str| row[name].as_u64().filter(|n| *n <= MAX).ok_or(UNKNOWN);
    let live = count("liveWorkers")?;
    let unknown = count("unknownWorkers")?;
    let runnable = count("runnableQueues")?;
    let _paused = count("pausedQueues")?; // Policy belongs to the owner/producer, not this reader.
    let sources = count("unknownSources")?;
    let total = live.checked_add(unknown).and_then(|n| n.checked_add(runnable))
        .and_then(|n| n.checked_add(sources)).filter(|n| *n <= MAX).ok_or(UNKNOWN)?;
    match row["status"].as_str() {
        Some("idle") if total == 0 => Ok(0),
        Some("busy") => Ok(total.max(1)),
        Some("unknown") => Err(UNKNOWN),
        _ => Err(UNKNOWN),
    }
}

pub(super) fn require_idle(value: &Value) -> Result<(), &'static str> {
    match global_count(value)? { 0 => Ok(()), _ => Err(BUSY) }
}

/// #171 (L3b): the kept Claude children the native runtime holds in THIS
/// process (`actors::parked`, `countClaudeCliParkedWork`) are live work, as
/// Node adds its own to the census it answers: each one is a live worker, and
/// an idle census with one becomes busy. A census that is already unknown or
/// malformed is left as it is (it cannot authorize anything either way); a
/// count that would overflow makes it unknown, as Node's `add` does.
pub(crate) fn with_native_parked_work(mut value: Value, parked: usize) -> Value {
    if parked == 0 || global_count(&value).is_err() {
        return value;
    }
    let live = value["liveWorkers"].as_u64().and_then(|n| n.checked_add(parked as u64)).filter(|n| *n <= MAX);
    match live {
        Some(live) => {
            value["liveWorkers"] = json!(live);
            if value["status"] == "idle" {
                value["status"] = json!("busy");
            }
        }
        None => {
            value["status"] = json!("unknown");
            value["unknownSources"] = json!(value["unknownSources"].as_u64().unwrap_or(0).saturating_add(1).min(MAX));
        }
    }
    value
}

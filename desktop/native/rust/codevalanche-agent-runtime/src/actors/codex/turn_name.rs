//! Interrupting a Codex turn: its id, also when Codex had not named it yet, and the answers.
use super::stop_id;
use codevalanche_codex_adapter::Session;
use serde_json::Value;
use std::time::{Duration, Instant};

/// How long a Stop waits for Codex to name the turn it was just asked for.
const TURN_NAME_WAIT: Duration = Duration::from_secs(5);
/// Stop came after the turn was requested and before Codex named it. Codex may
/// already be working on it and only its id can interrupt it, so the id is
/// awaited: from the answer, or for a compaction (whose answer has none) from
/// `turn/started`. What Codex writes meanwhile goes to `early`, for the turn's
/// end. `Ok(None)`: Codex refused the turn. `Err`: it did not answer in time.
pub(super) fn requested_turn(
    session: &mut Session,
    request: u64,
    compact: bool,
    thread: &str,
    early: &mut Vec<Value>,
    retired: impl Fn() -> bool,
) -> Result<Option<String>, ()> {
    let named = |turn: &Value| turn["id"].as_str().filter(|id| !id.is_empty()).map(str::to_owned);
    let until = Instant::now() + TURN_NAME_WAIT;
    loop {
        match session.take_response(request) {
            Some(Err(_)) => return Ok(None),
            Some(Ok(answer)) if !compact => return named(&answer["turn"]).map(Some).ok_or(()),
            _ => {}
        }
        let read = early.len();
        early.extend(session.drain_events());
        if let Some(turn) = early[read..].iter()
            .filter(|event| compact && event["method"] == "turn/started" && event["params"]["threadId"] == thread)
            .find_map(|event| named(&event["params"]["turn"]))
        {
            return Ok(Some(turn));
        }
        if retired() || Instant::now() >= until {
            return Err(());
        }
        match session.wait(Duration::from_millis(10)) {
            Err(error) if error.code != "timeout" => return Err(()),
            _ => {}
        }
    }
}

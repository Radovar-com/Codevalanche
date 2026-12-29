//! Interrupting a Codex turn: its id, also when Codex had not named it yet, and the answers.
use super::stop_id;
use codevalanche_codex_adapter::Session;
use serde_json::Value;
use std::time::{Duration, Instant};

/// How long a Stop waits for Codex to name the turn it was just asked for.
const TURN_NAME_WAIT: Duration = Duration::from_secs(5);
/// How long an app-server told to end is given to go.
const END_WAIT: Duration = Duration::from_secs(5);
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

/// An idle app-server told to end, since when. What the agent started stays, unless the
/// app-server does not go in time: then everything it holds ends with it.
#[derive(Default)]
pub(super) struct Ending(Option<Instant>);
impl Ending {
    /// `false`: it could not be told, or it had its time and is still here.
    pub(super) fn goes(&mut self, session: &mut Session) -> bool {
        match self.0 {
            None => {
                self.0 = Some(Instant::now());
                session.end_app_server().unwrap_or(false)
            }
            Some(since) => session.child_exit_code().is_some() || since.elapsed() < END_WAIT,
        }
    }
}

/// A turn nobody can interrupt must not go on unseen: the app-server ends (what the agent
/// started stays) and the next message resumes the thread in a fresh one. The end is awaited,
/// or that message would still go to it; what it writes meanwhile goes to `early`. `false`: it
/// could not be told, did not go in time, or the agent is being closed: everything it holds ends.
pub(super) fn end_app_server(session: &mut Session, early: &mut Vec<Value>, retired: impl Fn() -> bool) -> bool {
    if !session.end_app_server().unwrap_or(false) {
        return false;
    }
    let until = Instant::now() + END_WAIT;
    while session.child_exit_code().is_none() {
        if retired() || Instant::now() >= until {
            return false;
        }
        let read = session.wait(Duration::from_millis(10));
        early.extend(session.drain_events());
        // A broken connection answers at once: the end may still be on its way.
        if read.is_err_and(|error| error.code != "timeout") {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    true
}

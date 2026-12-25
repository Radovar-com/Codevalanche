//! Final delivery for Pi, Muse and OpenCode, after native cancellation and cleanup.
//! Only the adapter can decide whether a native cancellation counts as Stop.
use super::{outcome, ActorEventSink, ActorResult, NativeIdentity};
use serde_json::{json, Value};

/// Return the same failure code to the completion channel as to the run owner.
/// Missing closure evidence invalidates an answer, but never replaces the
/// original failure or changes a stopped turn into a failed one.
pub(super) fn report(
    sink: &dyn ActorEventSink,
    identity: Option<NativeIdentity>,
    turn: Result<Option<String>, String>,
    usage: Option<Value>,
    closure_confirmed: bool,
    cleanup_error: &'static str,
) -> Option<String> {
    let stopped = matches!(turn, Ok(None));
    let (answer, status) = match turn {
        Err(code) => (String::new(), Err(code)),
        Ok(Some(_)) if !closure_confirmed => (String::new(), Err(cleanup_error.to_owned())),
        Ok(answer) => (answer.unwrap_or_default(), Ok(())),
    };
    let _ = sink.result(ActorResult {
        identity,
        answer,
        outcome: outcome(&status, stopped),
        usage,
        context: None,
    });
    status.err()
}

/// Adds one model request to a turn's tokens. `read` answers input without
/// the cached prompt, output with the reasoning, cache read, cache written
/// and reasoning. A request that says nothing, or only zeros (a provider that
/// does not count), adds nothing.
pub(crate) fn add_usage(turn: &mut Option<Value>, request: &Value, read: impl Fn(&Value) -> [Option<u64>; 5]) {
    let counts = read(request);
    if counts.iter().flatten().all(|count| *count == 0) || counts[0].is_none() || counts[1].is_none() {
        return;
    }
    let usage = turn.get_or_insert_with(|| json!({}));
    let fields = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "reasoningOutputTokens"];
    for (field, count) in fields.into_iter().zip(counts) {
        if let Some(count) = count {
            usage[field] = json!(usage[field].as_u64().unwrap_or(0).saturating_add(count));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{actors::ActorOutcome, AgentResult};
    use std::sync::Mutex;

    #[derive(Default)]
    struct Capture(Mutex<Vec<ActorResult>>);

    impl ActorEventSink for Capture {
        fn commit(&self, _: serde_json::Value) -> AgentResult<()> {
            panic!("final results are private to the run owner");
        }
        fn result(&self, result: ActorResult) -> AgentResult<()> {
            self.0.lock().unwrap().push(result);
            Ok(())
        }
    }

    #[test]
    fn only_a_successful_answer_depends_on_confirmed_cleanup() {
        use crate::{muse::client as muse, opencode::endpoint, pi::client as pi};

        let now = std::time::Instant::now();
        let mut pi = pi::Client::new(pi::Context { run_id: "r".into(), connection_id: "p".into() }, true).unwrap();
        pi.get_state(now).unwrap();
        pi.expire(now + pi::REQUEST_TIMEOUT);
        let Some(pi::Out::Response { result: Err(pi_error), .. }) = pi.take_out().pop() else { panic!("Pi timeout") };

        let mut muse = muse::Client::new(muse::Context { run_id: "r".into(), connection_id: "m".into() }).unwrap();
        muse.initialize(now).unwrap();
        muse.expire(now + muse::REQUEST_TIMEOUT);
        let Some(muse::Out::Response { result: Err(muse_error), .. }) = muse.take_out().pop() else { panic!("Muse timeout") };

        let Some(endpoint::Outcome::Failed(endpoint_error)) = endpoint::Watcher::new().timeout() else { panic!("OpenCode timeout") };

        for (native, timeout, cleanup) in [
            (pi_error.code.as_str(), "pi_request_timeout", "pi_process_cleanup_unconfirmed"),
            (muse_error.code.as_str(), "msp_request_timeout", "muse_process_cleanup_unconfirmed"),
            (endpoint_error, "opencode_endpoint_timeout", "opencode_process_cleanup_unconfirmed"),
        ] {
            for closed in [false, true] {
                for (turn, expected, answer) in [
                    (Err(native.into()), ActorOutcome::Failed(timeout.into()), ""),
                    (Ok(None), ActorOutcome::Stopped, ""),
                    (Ok(Some("answer".into())), if closed { ActorOutcome::Completed } else {
                        ActorOutcome::Failed(cleanup.into())
                    }, if closed { "answer" } else { "" }),
                ] {
                    let sink = Capture::default();
                    let id = NativeIdentity::Acp { session_id: "fixture".into() };
                    let failure = report(&sink, Some(id.clone()), turn, Some(json!({"inputTokens": 7})), closed, cleanup);
                    let results = sink.0.lock().unwrap();
                    assert_eq!(results.len(), 1);
                    assert!(results[0].identity == Some(id));
                    assert_eq!(results[0].answer, answer);
                    // A turn that failed or was stopped used its tokens too.
                    assert_eq!(results[0].usage, Some(json!({"inputTokens": 7})));
                    assert!(results[0].outcome == expected, "{timeout}, closed={closed}");
                    let code = match expected {
                        ActorOutcome::Failed(code) => Some(code),
                        _ => None,
                    };
                    assert_eq!(failure, code);
                }
            }
        }
    }
}

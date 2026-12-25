//! What a finished Claude turn hands its run: the answer, its outcome and its
//! usage, without the run's known secrets or the session's own id.
use super::{ActorInbox, ActorOutcome, ActorResources, ActorResult, NativeIdentity};
use serde_json::Value;

pub(super) fn private_result(
    resources: &ActorResources,
    inbox: &ActorInbox,
    snapshot: &Value,
    stopped: bool,
    secrets: &[String],
) -> Result<(), String> {
    let identity = snapshot["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| NativeIdentity::Claude {
            session_id: s.into(),
        });
    if let Some(identity) = identity.clone() {
        inbox.set_identity(identity);
    }
    let outcome = if let Some(failure) = snapshot["failure"].as_str() {
        ActorOutcome::Failed(failure.into())
    } else if snapshot["success"] == true {
        ActorOutcome::Completed
    } else if stopped {
        ActorOutcome::Stopped
    } else {
        ActorOutcome::Failed("claude_native_result_incomplete".into())
    };
    let mut answer = codevalanche_agent_process::redaction::owner(
        snapshot["answer"].as_str().unwrap_or(""),
        secrets,
    );
    if let Some(NativeIdentity::Claude { session_id }) = &identity {
        answer = answer.replace(session_id, "[codevalanche-control-plane-redacted]");
    }
    resources
        .sink
        .result(ActorResult {
            identity,
            answer,
            outcome,
            usage: snapshot.get("usage").filter(|v| !v.is_null()).cloned(),
            context: snapshot.get("context").filter(|v| !v.is_null()).cloned(),
        })
        .map_err(|e| e.code)?;
    if !stopped && snapshot["success"] == false {
        if let Some(detail) = model_notice(resources, snapshot, secrets) {
            // A missing label must never replace the original identity refusal.
            let _ = resources.sink.commit(detail);
        }
    }
    Ok(())
}

/// Keep a correlated reply separate from the answer, under its own refusal code.
fn model_notice(resources: &ActorResources, snapshot: &Value, secrets: &[String]) -> Option<Value> {
    let initial = snapshot["modelId"].as_str()?;
    let session = snapshot["sessionId"].as_str().filter(|s| !s.is_empty())?;
    let mut initialized = false;
    let mut reported = None;
    let mut seen_assistant = false;
    for event in snapshot["events"].as_array()? {
        if event["type"] != "evidence" || event["kind"] != "stream_json" {
            continue;
        }
        let frame = &event["content"];
        if !frame["parent_tool_use_id"].is_null() {
            continue;
        }
        match (frame["type"].as_str(), frame["subtype"].as_str()) {
            (Some("system"), Some("init")) => {
                initialized = frame["model"] == initial;
                reported = None;
                seen_assistant = false;
            }
            (Some("system"), Some("model_refusal_fallback")) if initialized => {
                // The collector verified the named session before masking it.
                if reported.is_some() || !frame["session_id"].is_string()
                    || frame.get("original_model").is_some_and(|m| m != initial)
                {
                    return None;
                }
                reported = Some(frame["fallback_model"].as_str()?);
            }
            (Some("assistant"), _) if reported.is_some() => {
                seen_assistant = frame["message"]["model"].as_str() == reported;
            }
            (Some("result"), _) if frame["is_error"] == true => return None,
            (Some("result"), _) => initialized = false,
            _ => {}
        }
    }
    let reported = reported?;
    if initial == reported || snapshot["continuationFailure"].is_string() {
        return None;
    }
    let failure = &snapshot["identityFailure"];
    // A notice alone proves neither execution nor failure. Corroborate it with
    // the collector's own verdict, never by extracting labels from prose.
    let code = if failure["code"] == "claude_cli_executed_model_mismatch"
        && failure["message"] == format!("Claude executed {reported} instead of {initial}.")
    {
        "claude_cli_executed_model_mismatch"
    } else if failure.is_null() && seen_assistant && snapshot["terminal"] == true
        && snapshot["failure"] == format!("Claude CLI reported inconsistent model identities: {initial} then {reported}.")
    {
        "claude_cli_external_agent_failed"
    } else {
        return None;
    };
    let choice = &resources.model.facts().choice;
    let requested = if choice.is_native_default() { "default" } else { choice.model_id.as_str() };
    let requested = requested.strip_prefix("claude:").unwrap_or(requested);
    let concrete = regex::Regex::new(r"^claude-(?:opus|sonnet|haiku|fable)-[0-9]{1,8}(?:-[0-9]{1,8}){0,2}(?:\[1m\])?$").ok()?;
    let alias = matches!(requested, "default" | "best" | "opus" | "sonnet" | "haiku" | "fable" | "opusplan");
    if !concrete.is_match(initial) || !concrete.is_match(reported)
        || (!alias && requested != initial) || requested == reported
        || [requested, reported].iter().any(|label| label.contains(session)
            || codevalanche_agent_process::redaction::owner(label, secrets) != *label)
    {
        return None;
    }
    let mut detail = serde_json::json!({"requestedModel":requested,"reportedModel":reported});
    if code == "claude_cli_executed_model_mismatch" {
        if let Some(reply) = snapshot["observedReply"].as_str() {
            let safe = codevalanche_agent_process::redaction::owner(reply, secrets);
            detail["observedReply"] = Value::String(safe.replace(session, "[codevalanche-control-plane-redacted]"));
        }
    }
    Some(serde_json::json!({"kind":"failure_detail","code":code,"detail":detail}))
}

#[cfg(test)]
#[path = "claude_notice_history_tests.rs"]
mod notice_history_tests;

#[cfg(test)]
mod model_result_tests {
    use super::*;
    use crate::actors::{controls::control_channel, ActorAuthority, ActorEventSink};
    use crate::ports::{LaunchMaterial, ModelFacts, ModelReservation};
    use crate::AgentResult;
    use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput, SetupGuard};
    use codevalanche_claude_adapter::Collector;
    use serde_json::json;
    use std::sync::{atomic::AtomicBool, mpsc::SyncSender, Arc, Mutex};

    const SESSION: &str = "11111111-2222-4333-8444-555555555555";
    const ORIGINAL: &str = "claude-opus-5-6";
    const OTHER: &str = "claude-opus-4-8";
    const ANSWER: &str = "The square is blue.";

    mod refused_reply {
        include!("claude_refused_reply_tests.rs");
    }

    struct Selection(ModelFacts);
    struct Unused;
    impl ModelReservation for Selection {
        fn facts(&self) -> &ModelFacts { &self.0 }
        fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> { unreachable!() }
        fn assert_current(&self) -> AgentResult<()> { unreachable!() }
    }
    impl ActorAuthority for Unused {
        fn before_setup(&self) -> std::io::Result<Box<dyn SetupGuard>> { unreachable!() }
        fn assert_current(&self) -> AgentResult<()> { unreachable!() }
    }
    impl HelperRunner for Unused {
        fn run(
            &self,
            _: &mut std::process::Command,
            _: std::time::Duration,
            _: usize,
            _: &AtomicBool,
            _: SyncSender<Result<(), ProbeError>>,
        ) -> Result<ProbeOutput, ProbeError> {
            unreachable!()
        }
    }

    #[derive(Default)]
    struct Capture(Mutex<Option<ActorResult>>, Mutex<Option<Value>>);
    impl ActorEventSink for Capture {
        fn commit(&self, event: Value) -> AgentResult<()> {
            assert_eq!(event["kind"], "failure_detail");
            assert!(self.1.lock().unwrap().replace(event).is_none());
            Ok(())
        }
        fn result(&self, result: ActorResult) -> AgentResult<()> {
            assert!(self.0.lock().unwrap().replace(result).is_none());
            Ok(())
        }
    }

    fn turn(expected: &str, announced: bool, actual: &str) -> (Value, ActorResult) {
        let (snapshot, result, detail) = collect_turn(expected, announced, actual, "");
        if !announced || actual == ORIGINAL {
            assert!(detail.is_none());
        }
        (snapshot, result)
    }

    pub(super) fn collect_turn(
        expected: &str, announced: bool, actual: &str, prefix: &str,
    ) -> (Value, ActorResult, Option<Value>) {
        let mut collector = Collector::with_clock(json!({
            "expectedIdentity":{"modelId":expected,"sessionId":SESSION}
        }), || 1000);
        collector.frame(json!({
            "type":"system","subtype":"init","session_id":SESSION,"model":ORIGINAL
        }));
        if !prefix.is_empty() {
            collector.frame(json!({
                "type":"assistant","session_id":SESSION,
                "message":{"id":"msg_prefix","role":"assistant","model":ORIGINAL,
                    "content":[{"type":"text","text":prefix}]}
            }));
        }
        if announced {
            collector.frame(json!({
                "type":"system","subtype":"model_refusal_fallback","session_id":SESSION,
                "original_model":ORIGINAL,"fallback_model":OTHER
            }));
        }
        collector.frame(json!({
            "type":"assistant","session_id":SESSION,
            "message":{"id":"msg_a","role":"assistant","model":actual,
                "content":[{"type":"text","text":ANSWER}]}
        }));
        collector.frame(json!({
            "type":"result","subtype":"success","session_id":SESSION,
            "num_turns":1,"is_error":false,"result":ANSWER
        }));
        collector.finalize();
        let snapshot = collector.snapshot();
        let sink = Arc::new(Capture::default());
        let resources = ActorResources {
            accepted_material: None,
            model: Arc::new(Selection(ModelFacts {
                choice: crate::ports::ModelChoice {
                    model_id: if expected == "codevalanche-harness-default" {
                        String::new()
                    } else { expected.into() },
                    driver_id: "anthropic-cli".into(), harness_id: "claude-code".into(),
                    connection_id: "example".into(),
                },
                account: Value::Null, model: Value::Null, connection: Value::Null,
                bound_usage: crate::ports::BoundUsage::Unknown, credential_generation: String::new(),
            })),
            authority: Arc::new(Unused),
            runner: Arc::new(Unused),
            sink: sink.clone(),
        };
        let (_handle, inbox) = control_channel(1);
        private_result(&resources, &inbox, &snapshot, false, &[]).unwrap();
        let result = sink.0.lock().unwrap().take().unwrap();
        let detail = sink.1.lock().unwrap().take();
        (snapshot, result, detail)
    }

    #[test]
    fn an_unconfirmed_model_notice_keeps_only_the_bound_prefix_and_names_both_models() {
        let prefix = "The circle is red.";
        let (snapshot, result, detail) = collect_turn(ORIGINAL, true, OTHER, prefix);
        assert_eq!(snapshot["success"], false);
        assert_eq!(snapshot["identityFailure"]["code"], "claude_cli_executed_model_mismatch");
        assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
        assert_eq!(result.answer, prefix);
        assert_eq!(detail, Some(json!({
            "kind":"failure_detail","code":"claude_cli_executed_model_mismatch",
            "detail":{"requestedModel":ORIGINAL,"reportedModel":OTHER}
        })));
    }

    #[test]
    fn a_model_notice_distinguishes_the_choice_from_the_initial_model() {
        for (expected, requested) in [("opus", "opus"), ("codevalanche-harness-default", "default")] {
            let (_, result, detail) = collect_turn(expected, true, OTHER, "");
            assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
            assert_eq!(detail, Some(json!({
                "kind":"failure_detail","code":"claude_cli_external_agent_failed",
                "detail":{"requestedModel":requested,"reportedModel":OTHER}
            })));
        }
        for actual in [ORIGINAL, "claude-sonnet-5", "Claude switched to another model"] {
            let (_, _, detail) = collect_turn(ORIGINAL, true, actual, "");
            assert!(detail.is_none());
        }
    }

    #[test]
    fn a_bound_model_delivers_its_own_answer() {
        let (snapshot, result) = turn(ORIGINAL, false, ORIGINAL);
        assert_eq!(snapshot["success"], true);
        assert!(result.outcome == ActorOutcome::Completed);
        assert_eq!(result.answer, ANSWER);
    }

    #[test]
    fn a_model_notice_does_not_authorize_another_model() {
        for announced in [false, true] {
            let (snapshot, result) = turn(ORIGINAL, announced, OTHER);
            assert_eq!(snapshot["identityFailure"]["code"], "claude_cli_executed_model_mismatch");
            assert_eq!(snapshot["success"], false);
            assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
            assert!(result.answer.is_empty());
        }
    }

    #[test]
    fn an_unannounced_model_change_is_not_a_completed_delivery() {
        let (snapshot, result) = turn("opus", false, OTHER);
        assert!(snapshot["failure"].is_string());
        assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
        assert_eq!(result.answer, ANSWER);
    }

    #[test]
    fn a_model_conflict_never_confirms_an_alias_or_default_turn() {
        for alias in ["opus", "codevalanche-harness-default"] {
            for announced in [false, true] {
                let (snapshot, result) = turn(alias, announced, OTHER);
                assert_eq!(snapshot["terminal"], true);
                assert!(snapshot["failure"].is_string());
                assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
                assert_eq!(result.answer, ANSWER);
                assert_eq!(snapshot["success"], false);
            }
            let (snapshot, result) = turn(alias, false, ORIGINAL);
            assert_eq!(snapshot["success"], true);
            assert!(result.outcome == ActorOutcome::Completed);
            assert_eq!(result.answer, ANSWER);
        }
    }

    #[test]
    fn the_terminal_answer_and_delivery_receipt_agree_after_a_model_notice() {
        let (snapshot, result) = turn("opus", true, OTHER);
        assert_eq!(snapshot["terminal"], true);
        assert!(snapshot["identityFailure"].is_null());
        assert_eq!(result.answer, ANSWER);
        assert_eq!(snapshot["success"], result.outcome == ActorOutcome::Completed);
    }
}

/// A `result` names every message its turn answered (`user_message_uuids`, since
/// 2.1.259). One that names messages, and not the one this run sent, ended another
/// turn. An older CLI names only the last one, which may be a steer of this same
/// turn, or none: that says nothing here.
pub(super) fn names_another_message(frame: &Value, sent: Option<&str>) -> bool {
    let Some(sent) = sent.filter(|_| frame["type"] == "result") else { return false };
    frame["user_message_uuids"].as_array().is_some_and(|ids| !ids.is_empty() && !ids.iter().any(|id| id == sent))
}
/// The turn of the message this run sent is open even if no init was read: Claude
/// Code sends that message back, or ends the turn with a `result` that names it.
/// Measured (1.0.128, 2.1.200, 2.1.357): it comes back only after the last turn's
/// `result`, so while that one is owed only the turn's own `result` counts.
pub(super) fn opens_this_turn(frame: &Value, sent: Option<&str>, last_turn_owes_its_result: bool) -> bool {
    let Some(sent) = sent else { return false };
    match frame["type"].as_str() {
        Some("user") => !last_turn_owes_its_result && frame["uuid"] == sent && frame["parent_tool_use_id"].is_null(),
        Some("result") => frame["user_message_uuids"].as_array().is_some_and(|ids| ids.iter().any(|id| id == sent)),
        _ => false,
    }
}
/// S4 (RV1 G1): a Stop leaves a tail to wait for only when its turn has not
/// delivered its terminal result yet; that `result` is what confirms the Stop.
pub(super) fn stop_leaves_a_tail(turn_has_result: bool) -> bool {
    !turn_has_result
}

#[cfg(test)]
mod n10_s4_g1_tests {
    use serde_json::json;
    #[test]
    fn only_a_frame_that_names_the_sent_message_opens_its_turn() {
        let opens = |frame, owed| super::opens_this_turn(&frame, Some("b"), owed);
        assert!(opens(json!({"type":"user","isReplay":true,"uuid":"b"}), false));
        assert!(!opens(json!({"type":"user","isReplay":true,"uuid":"b"}), true), "the stopped turn has not ended");
        assert!(!opens(json!({"type":"user","isReplay":true,"uuid":"a"}), false));
        assert!(!opens(json!({"type":"user","uuid":"b","parent_tool_use_id":"tool"}), false), "a helper's");
        assert!(opens(json!({"type":"result","user_message_uuids":["b"]}), true));
        assert!(!opens(json!({"type":"result","uuid":"b","user_message_uuids":["a"]}), false));
        assert!(!opens(json!({"type":"result","user_message_uuid":"b"}), false));
        assert!(!opens(json!({"type":"assistant","uuid":"b"}), false));
        assert!(!super::opens_this_turn(&json!({"type":"user","uuid":null}), None, false));
    }
    /// The result's own uuid is not the message it answers.
    #[test]
    fn a_result_that_names_another_message_ended_another_turn() {
        let another = |frame, sent| super::names_another_message(&frame, sent);
        let ours = Some("b");
        assert!(another(json!({"type":"result","uuid":"b","user_message_uuid":"a","user_message_uuids":["a"]}), ours));
        assert!(!another(json!({"type":"result","user_message_uuid":"a"}), ours), "the last message alone may be a steer of this turn");
        assert!(!another(json!({"type":"result","user_message_uuid":"c","user_message_uuids":["b","c"]}), ours), "merged with a later one");
        assert!(!another(json!({"type":"result","uuid":"x"}), ours), "an older CLI names nothing");
        assert!(!another(json!({"type":"result","user_message_uuids":["a"]}), None), "a run that named no message");
        assert!(!another(json!({"type":"assistant","user_message_uuids":["a"]}), ours));
    }
    /// RV1 G1: Stop after the turn's result skips nothing of the next turn;
    /// Stop before it skips the stopped turn's tail, as before.
    #[test]
    fn n10_s4_g1_a_stop_after_the_result_leaves_no_tail_to_skip() {
        assert!(!super::stop_leaves_a_tail(true), "the result is in: the next frames are the next turn's");
        assert!(super::stop_leaves_a_tail(false), "an open turn's tail is still to come");
    }
}

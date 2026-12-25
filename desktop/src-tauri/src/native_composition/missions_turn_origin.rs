use codevalanche_agent_runtime::runtime::NativeToolRequest;

/// n10 A1 (K1.3): who started a turn the engine did not start. Harness:
/// the CLI's own wake (`is_harness_turn_input`). Owner: the runtime's
/// admission mark on the run (S5.9), carried in the policy context the
/// runtime builds from the run's journal, never the request's words.
/// A run that goes on with an answered question goes on for whoever answered:
/// the owner, or the coordinator, which does not run while the project is paused.
/// Anything else is unknown (no "owner = the rest"), as a queued timer's or
/// another agent's turn is (`AUTOMATIC_QUEUE_MARK`).
pub(crate) fn turn_origin(request: &NativeToolRequest) -> codevalanche_missions::turns::TurnOrigin {
    use codevalanche_missions::turns::TurnOrigin;
    // "Reia singură" (Maintainer, 16 Nov 2026): the app's own turn after a restart
    // stopped the agent's background work is the agent's own work too.
    if codevalanche_agent_runtime::runtime::harness_turns::is_harness_turn_input(&request.input)
        || codevalanche_agent_runtime::runtime::restart_resume::is_restart_resume_input(&request.input)
    {
        TurnOrigin::Harness
    } else if request.user_question_resume.is_some() || request.policy_context["admittedVia"] == codevalanche_agent_runtime::runtime::OWNER_ROUTE_MARK {
        TurnOrigin::Owner
    } else {
        TurnOrigin::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    /// F04: only trusted marks name the owner; an answered question goes on as theirs.
    #[test]
    fn f04_a_queued_timer_is_not_the_owner_and_an_answered_question_is() {
        use codevalanche_agent_runtime::runtime::{AUTOMATIC_QUEUE_MARK, OWNER_ROUTE_MARK};
        use codevalanche_missions::turns::TurnOrigin;
        let request = |mark: &str, resume: Option<Value>| NativeToolRequest {
            run_id: "run-1".into(), tool_call_id: "tool-1".into(), capability_id: "external_agent.run".into(), provider_id: "external-agent".into(),
            input: json!({"prompt": "due", "admittedVia": OWNER_ROUTE_MARK}), operation: Value::Null, policy_context: json!({"admittedVia": mark}),
            user_question_resume: resume, effective_effort: None, quota_replay: None, accepted_material: None,
        };
        assert_eq!(turn_origin(&request(OWNER_ROUTE_MARK, None)), TurnOrigin::Owner);
        assert_eq!(turn_origin(&request(AUTOMATIC_QUEUE_MARK, None)), TurnOrigin::Unknown);
        assert_eq!(turn_origin(&request(AUTOMATIC_QUEUE_MARK, Some(json!({})))), TurnOrigin::Owner);
    }
}

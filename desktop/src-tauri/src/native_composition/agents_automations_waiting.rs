//! Whether an automation's run waits for something outside this machine.
use codevalanche_agent_runtime::runtime::background_resume::resume_eligible;
use serde_json::Value;

/// It asked the owner something (a native permission, a question) and works on nothing
/// until the answer, or it is parked on a usage limit. It stays its automation's run;
/// the other automations need not wait with it.
pub fn waits_outside(running: bool, state: &Value) -> bool {
    let asked = state["pendingApprovalIds"].as_array().is_some_and(|ids| !ids.is_empty()) || state["pendingUserQuestion"]["status"] == "waiting";
    asked || (!running && resume_eligible(state))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_what_waits_for_an_answer_or_a_limit_waits_outside() {
        let state = |approvals: Value, question: Value, output: Value| json!({
            "status": "running", "pendingApprovalIds": approvals, "pendingUserQuestion": question,
            "toolCalls": [{"capabilityId": "external_agent.run", "status": "requested", "output": output}],
        });
        assert!(!waits_outside(true, &state(json!([]), Value::Null, Value::Null)), "an agent at work");
        assert!(waits_outside(true, &state(json!(["a1"]), Value::Null, Value::Null)));
        assert!(waits_outside(true, &state(json!([]), json!({"status": "waiting"}), Value::Null)));
        for answered in ["answered", "resuming"] {
            assert!(!waits_outside(true, &state(json!([]), json!({"status": answered}), Value::Null)), "{answered}: it works again");
        }
    }
}

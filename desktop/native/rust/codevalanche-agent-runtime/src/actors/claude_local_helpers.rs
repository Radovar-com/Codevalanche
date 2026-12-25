//! On the app's own local engine, a helper agent works inside the turn that
//! started it.
//!
//! Claude Code runs helpers in the background unless its Agent tool says
//! otherwise. The engine's reservation ends with the turn, so that another
//! model can load; helpers left behind then have no model, and every request
//! they make is refused (23 Dec 2026, two agents of three). The engine answers
//! one request at a time, so nothing ran faster in the background either.
//!
//! This only fills in that one field of the call. It decides no permission,
//! and has its own callback, apart from the delete guard's. Background shell
//! commands need no model and stay as they are.
use serde_json::{json, Value};

const HELPER_TOOLS: [&str; 2] = ["Agent", "Task"];

pub(super) struct LocalHelpers {
    callback_id: Option<String>,
}

impl LocalHelpers {
    /// `local`: the run's model is held on the app's own engine.
    pub(super) fn new(local: bool) -> Self {
        Self { callback_id: local.then(|| format!("{:032x}", rand::random::<u128>())) }
    }

    /// What this rule adds to the session's `PreToolUse` hooks: nothing off
    /// the local engine, so every other account's request stays the same.
    pub(super) fn matcher(&self) -> Option<Value> {
        self.callback_id
            .as_ref()
            .map(|id| json!({"matcher":HELPER_TOOLS.join("|"),"hookCallbackIds":[id],"timeout":super::ANSWER_LIMIT}))
    }

    pub(super) fn response(&self, id: &str, request: &Value) -> Option<Value> {
        if request["subtype"] != "hook_callback" || request["callback_id"] != self.callback_id.as_deref()? {
            return None;
        }
        let input = &request["input"];
        let helper = input["tool_name"].as_str().is_some_and(|name| HELPER_TOOLS.contains(&name));
        let answer = match input["tool_input"].as_object() {
            Some(call) if helper && input["hook_event_name"] == "PreToolUse" => {
                // The CLI replaces the whole input, so every field goes back.
                let mut call = call.clone();
                call.insert("run_in_background".into(), json!(false));
                json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":call}})
            }
            _ => json!({}),
        };
        Some(json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":answer}}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(callback: &str, tool: &str, input: Value) -> Value {
        json!({"subtype":"hook_callback","callback_id":callback,"input":{"hook_event_name":"PreToolUse","tool_name":tool,"tool_input":input}})
    }

    #[test]
    fn a_helper_on_the_local_engine_stays_in_the_turn_and_keeps_every_other_field() {
        let rule = LocalHelpers::new(true);
        let callback = rule.callback_id.clone().unwrap();
        for asked in [json!({"prompt":"p","description":"d"}), json!({"prompt":"p","description":"d","run_in_background":true})] {
            let answer = rule.response("r", &call(&callback, "Agent", asked)).unwrap();
            let output = &answer["response"]["response"]["hookSpecificOutput"];
            assert_eq!(output["updatedInput"], json!({"prompt":"p","description":"d","run_in_background":false}));
            assert!(output.get("permissionDecision").is_none(), "the rule decides no permission");
        }
    }

    #[test]
    fn it_answers_nothing_that_is_not_its_own_and_is_absent_off_the_local_engine() {
        let rule = LocalHelpers::new(true);
        let callback = rule.callback_id.clone().unwrap();
        assert!(rule.response("r", &call("another-callback", "Bash", json!({"command":"rm x"}))).is_none());
        let shell = rule.response("r", &call(&callback, "Bash", json!({"command":"rm x"}))).unwrap();
        assert_eq!(shell["response"]["response"], json!({}));
        let cloud = LocalHelpers::new(false);
        assert!(cloud.matcher().is_none());
        assert!(cloud.response("r", &call(&callback, "Agent", json!({}))).is_none());
    }
}

//! A run's notice (`summary` evidence): a code the conversation says in the person's language.
use super::state::{get, number_string, Narration, StepsState};
use serde_json::{Map, Value};

/// The codes a run's `summary` evidence may carry as `notice`.
const RUN_NOTICES: [&str; 1] = [crate::runtime::plugin_launch::CONNECTORS_UNAVAILABLE];

/// The warning a known notice becomes. Words without a known code are no step.
pub(super) fn of(event: &Value, payload: &Map<String, Value>) -> Option<Narration> {
    let code = RUN_NOTICES.into_iter().find(|code| get(payload, "notice") == *code)?;
    let id = format!("warning:{}", number_string(&event["seq"]));
    let mut item = StepsState::narration_item(id, "warning", code.to_owned(), None);
    item.notice = Some(code);
    Some(item)
}

#[cfg(test)]
mod run_notice_tests {
    use crate::steps::state::fold_steps;
    use serde_json::json;

    fn evidence(seq: u64, payload: serde_json::Value) -> serde_json::Value {
        json!({"v":1,"runId":"run-notice","seq":seq,"ts":"2026-12-23T10:00:00.000Z","kind":"evidence.added","payloadV":1,"payload":payload})
    }

    /// 1.1.90.3: Claude Code started without the person's servers; the run's
    /// code reaches the conversation as one warning, said in their language.
    #[test]
    fn a_connectors_notice_becomes_one_warning_with_its_code() {
        let events = [
            json!({"v":1,"runId":"run-notice","seq":1,"ts":"2026-12-23T10:00:00.000Z","kind":"run.started","payloadV":1,"payload":{}}),
            evidence(2, json!({"kind":"summary","content":"connectors_unavailable","notice":"connectors_unavailable","toolCallId":"t","capabilityId":"external_agent.run","providerId":"claude-code"})),
            // Words without a known code stay out of the conversation, as before.
            evidence(3, json!({"kind":"summary","content":"something else","notice":"not_a_known_code"})),
            evidence(4, json!({"kind":"summary","content":"plain summary"})),
        ];
        let snapshot = fold_steps(&events, None).unwrap();
        let narration = snapshot["narration"].as_array().unwrap();
        assert_eq!(narration.len(), 1, "{snapshot}");
        assert_eq!(narration[0]["kind"], "warning");
        assert_eq!(narration[0]["notice"], "connectors_unavailable");
        assert_eq!(narration[0]["id"], "warning:2");
    }
}

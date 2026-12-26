//! Some successful Codex turns omit the phase and the last text deltas.
//! Keep the live stream untouched. Only an unambiguous root message can
//! complete its own prefix after the matching turn has settled.
use serde_json::Value;

#[derive(Default)]
pub(super) struct SingleAnswer {
    item: Option<String>,
    body: Option<String>,
    ambiguous: bool,
    completed: bool,
}

impl SingleAnswer {
    pub(super) fn observe(
        &mut self,
        method: &str,
        params: &Value,
        thread: &str,
        turn: &str,
        visible: &Value,
    ) {
        if self.ambiguous || self.completed {
            return;
        }
        let item = &params["item"];
        let id = match method {
            "turn/completed" if params["threadId"] == thread && params["turn"]["id"] == turn => {
                self.completed = params["turn"]["status"] == "completed";
                self.ambiguous = !self.completed;
                return;
            }
            "item/agentMessage/delta" => &params["itemId"],
            "item/started" | "item/completed" if item["type"] == "agentMessage" => &item["id"],
            _ => return,
        };
        // Ignore child threads. A message on the root without enough
        // identity, or from a different turn, must never supply a suffix.
        if params["threadId"].as_str().is_some_and(|id| id != thread) {
            return;
        }
        let Some(id) = id.as_str().filter(|id| !id.trim().is_empty()) else {
            self.ambiguous = true;
            return;
        };
        if thread.is_empty()
            || turn.is_empty()
            || params["threadId"] != thread
            || params["turnId"] != turn
            || self.item.as_deref().is_some_and(|previous| previous != id)
            || self.body.is_some()
            || !item["phase"].is_null()
            || !params["phase"].is_null()
            || !params["parentThreadId"].is_null()
            || !params["parentToolUseId"].is_null()
            || !item["parentThreadId"].is_null()
            || !item["parentToolUseId"].is_null()
            || (!item["role"].is_null() && item["role"] != "assistant")
            || (!item["author"].is_null() && item["author"] != "assistant")
        {
            self.ambiguous = true;
            return;
        }
        self.item.get_or_insert_with(|| id.to_owned());
        if method == "item/completed" {
            // NotificationProjector has already applied the owner's text
            // policy and known-secret list. Never select the raw frame.
            if !item["text"].is_string() {
                self.ambiguous = true;
                return;
            }
            self.body = visible["assistantMessage"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .map(codevalanche_agent_process::redaction::known_forms);
        }
    }

    pub(super) fn resolve(self, stream: &str, success: bool) -> String {
        if success && self.completed && !self.ambiguous {
            if let Some(full) = self.body.filter(|text| text.starts_with(stream)) {
                return full;
            }
        }
        stream.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn select(events: &[(&str, Value)], successful: bool) -> String {
        let mut answer = SingleAnswer::default();
        for (method, params) in events {
            let state = json!({"assistantMessage": params["item"]["text"]});
            answer.observe(method, params, "root", "turn", &state);
        }
        answer.resolve("Start", successful)
    }

    fn body() -> Value {
        json!({"threadId":"root","turnId":"turn","item":{"id":"a","type":"agentMessage","text":"Start and finish"}})
    }

    fn done() -> (&'static str, Value) {
        (
            "turn/completed",
            json!({"threadId":"root","turn":{"id":"turn","status":"completed"}}),
        )
    }

    #[test]
    fn only_a_success_with_a_complete_identity_can_supply_missing_text() {
        let full = ("item/completed", body());
        assert_eq!(select(&[full.clone(), done()], true), "Start and finish");
        assert_eq!(select(&[full.clone(), done()], false), "Start");
        assert_eq!(select(&[full.clone()], true), "Start");
        assert_eq!(select(&[done(), full], true), "Start");
        for key in ["threadId", "turnId"] {
            let mut item = body();
            item[key] = Value::Null;
            assert_eq!(select(&[("item/completed", item), done()], true), "Start");
        }
    }

    #[test]
    fn a_child_changed_author_or_second_message_cannot_be_chosen() {
        let mut child = body();
        child["threadId"] = json!("child");
        let mut second = body();
        second["item"]["id"] = json!("b");
        assert_eq!(select(&[("item/completed", child), done()], true), "Start");
        assert_eq!(
            select(
                &[
                    ("item/completed", body()),
                    ("item/completed", second),
                    done()
                ],
                true
            ),
            "Start"
        );
        for (field, value) in [
            ("id", ""),
            ("phase", "commentary"),
            ("author", "user"),
            ("role", "tool"),
        ] {
            let mut other = body();
            other["item"][field] = json!(value);
            assert_eq!(select(&[("item/completed", other), done()], true), "Start");
        }
    }
}

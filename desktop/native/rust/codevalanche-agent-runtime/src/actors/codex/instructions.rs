//! The app's own instructions on a Codex thread. Codex reads a thread's
//! `developerInstructions` once, when the thread starts: on a later resume it
//! accepts new ones and still sends the model the old (0.156.1 to 0.179.0).
//! `collaborationMode` on the turn is what it does follow: the instructions
//! reach the model with that turn, stay for the next ones, through a restart
//! and a compaction, and are sent again only when they change.
use serde_json::{json, Value};

/// Codex keeps what it already told the model in the conversation, so
/// instructions that no longer apply are taken back in words.
pub(super) const WITHDRAWN: &str = "The earlier collaboration_mode instructions in this conversation no longer apply.";

/// The turn's request for `text`; [`ThreadSettings::complete`] adds the model.
pub(crate) fn request(turn: &mut Value, text: &str) {
    turn["collaborationMode"] = json!({"mode": "default", "settings": {"developer_instructions": text}});
}

/// What the thread runs on now, as Codex answered it and as the turns changed it.
#[derive(Default)]
pub(super) struct ThreadSettings {
    model: Value,
    effort: Value,
    instructions: Option<String>,
}
impl ThreadSettings {
    /// The answer to `thread/start`, `thread/resume` or `thread/fork`.
    pub(super) fn answered(&mut self, response: &Value) {
        self.model = response["model"].clone();
        self.effort = response["reasoningEffort"].clone();
        self.instructions = response["collaborationMode"]["settings"]["developer_instructions"]
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_owned);
    }

    /// The turn as Codex is asked for it. A collaboration mode replaces the
    /// turn's model and effort, so it repeats them, or the thread's own when
    /// the turn names none.
    pub(super) fn complete(&mut self, turn: &mut Value) -> Result<(), String> {
        for (known, field) in [(&mut self.model, "model"), (&mut self.effort, "effort")] {
            if let Some(value) = turn.get(field).filter(|value| !value.is_null()) {
                *known = value.clone();
            }
        }
        let wanted = turn["collaborationMode"]["settings"]["developer_instructions"].as_str().map(str::to_owned);
        let text = match (wanted, self.instructions.as_deref()) {
            (Some(text), _) => text,
            (None, Some(standing)) if standing != WITHDRAWN => WITHDRAWN.to_owned(),
            (None, _) => {
                turn.as_object_mut().map(|fields| fields.remove("collaborationMode"));
                return Ok(());
            }
        };
        if !self.model.is_string() {
            return Err("codex_thread_identity_missing".into());
        }
        request(turn, &text);
        turn["collaborationMode"]["settings"]["model"] = self.model.clone();
        turn["collaborationMode"]["settings"]["reasoning_effort"] = self.effort.clone();
        self.instructions = Some(text);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(turn: &Value) -> Value {
        turn["collaborationMode"]["settings"].clone()
    }

    #[test]
    fn a_thread_without_the_apps_instructions_is_asked_for_nothing_more() {
        let mut thread = ThreadSettings::default();
        thread.answered(&json!({"model": "m", "reasoningEffort": "high"}));
        let mut turn = json!({"input": []});
        thread.complete(&mut turn).unwrap();
        assert_eq!(turn, json!({"input": []}));
    }

    #[test]
    fn instructions_keep_the_turns_model_and_effort_or_the_threads() {
        let mut thread = ThreadSettings::default();
        thread.answered(&json!({"model": "own", "reasoningEffort": "high"}));
        let mut turn = json!({});
        request(&mut turn, "Lead.");
        thread.complete(&mut turn).unwrap();
        assert_eq!(settings(&turn), json!({"developer_instructions": "Lead.", "model": "own", "reasoning_effort": "high"}));
        let mut turn = json!({"model": "picked", "effort": "low"});
        request(&mut turn, "Lead.");
        thread.complete(&mut turn).unwrap();
        assert_eq!(settings(&turn), json!({"developer_instructions": "Lead.", "model": "picked", "reasoning_effort": "low"}));
    }

    #[test]
    fn instructions_that_ended_are_taken_back_once() {
        let mut thread = ThreadSettings::default();
        thread.answered(&json!({"model": "m", "collaborationMode": {"settings": {"developer_instructions": "Lead."}}}));
        let mut turn = json!({});
        thread.complete(&mut turn).unwrap();
        assert_eq!(settings(&turn)["developer_instructions"], WITHDRAWN);
        for resumed in [false, true] {
            if resumed {
                thread.answered(&json!({"model": "m", "collaborationMode": turn["collaborationMode"]}));
            }
            let mut next = json!({});
            thread.complete(&mut next).unwrap();
            assert_eq!(next, json!({}));
        }
    }
}

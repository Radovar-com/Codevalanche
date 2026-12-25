//! f26 (pas 2): a helper's question goes to the coordinator first, the way
//! Helpers ask their coordinator before the owner. The coordinator is
//! woken as soon as a helper asks (an approval still waits for the owner
//! first), and it answers the question itself with `missions_answer_agent`.
//! Only a plain question (its options or free text) is answered here: an
//! approval and an MCP server's form stay the owner's.

use serde_json::{json, Map, Value};

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState};

/// The helper's open request is a plain question the coordinator may answer.
pub fn is_question(card: &Value) -> bool {
    card["kind"] == "question"
}

/// The coordinator's `{questionId: {options, text}}` in the runtime's own
/// shape, `{questionId: {selectedOptionIds, freeText}}`. Anything else in an
/// entry is refused by the runtime's own check, not guessed here.
pub fn runtime_answers(answers: &Map<String, Value>) -> Value {
    let entries = answers.iter().map(|(id, answer)| {
        let mut out = Map::new();
        if let Some(options) = answer.get("options") {
            out.insert("selectedOptionIds".into(), options.clone());
        }
        if let Some(text) = answer.get("text") {
            out.insert("freeText".into(), text.clone());
        }
        (id.clone(), Value::Object(out))
    });
    Value::Object(entries.collect())
}

impl Missions {
    /// `missions_answer_agent`: passes the coordinator's answer into the
    /// helper's open question. `Ok(Err(sentence))` is a refusal the model can
    /// act on; the helper is untouched then.
    pub fn answer_agent(&self, workspace_id: &str, reference: &str, answers: &Map<String, Value>) -> MissionsResult<Result<Agent, String>> {
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        let open = (agent.state == AgentState::Waiting).then(|| self.ports.pending_requests(&project, &agent)).flatten().unwrap_or_default();
        if open.is_empty() {
            return Ok(Err(format!("\"{}\" has no open question; send it a message with missions_message_agent instead.", agent.title)));
        }
        let Some(card) = open.iter().find(|card| is_question(card)) else {
            return Ok(Err(format!(
                "\"{}\" waits for the owner's approval or a form, not a question; only the owner can answer it. Tell the owner exactly what to click.",
                agent.title
            )));
        };
        let request_id = card["requestId"].as_str().unwrap_or_default();
        // Kept before the answer goes out: a crash right after it never turns it into the owner's.
        let by = crate::owed_answers::coordinator_answer_key(agent.run_id.as_deref().unwrap_or_default(), request_id);
        self.store.set_watch_value(workspace_id, &by, "1")?;
        if let Err(reason) = self.ports.answer_question(&project, &agent, request_id, &runtime_answers(answers)) {
            // Recorded but not passed on is still the coordinator's.
            let recorded = agent.run_id.as_deref().and_then(|run| self.ports.run_events(run)).unwrap_or_default()
                .iter().any(|e| e["kind"] == "user_question.answered" && e["payload"]["requestId"] == request_id);
            if !recorded {
                self.store.set_watch_value(workspace_id, &by, "")?;
            }
            return Ok(Err(reason));
        }
        self.ports.changed(&project);
        Ok(Ok(agent))
    }
}

/// The tool's success, with the note the model reads.
pub fn answered(agent: &Agent) -> Value {
    json!({"ok": true, "agent": crate::tools::agent_json(agent),
        "note": "answered; it continues its turn. Tell the owner in one line what you answered."})
}
